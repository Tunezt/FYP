"""Every screen shows the café's own clock, and the owner can choose it.

The café is in Banjarmasin (WITA); phones, tablets and the server are set to
whatever they are set to. Each page learns the café's zone from the first
answer it gets, the night reports on the day that just ended, and changing the
zone touches nothing that is already stored.

Needs the local Postgres (roadmap §2). No skip marker.
"""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.core.security import create_pairing_token, create_token
from app.jobs.nightly import moment_of
from app.models import Business
from app.services.printing import _local
from tests.test_open_bills import _bill
from tests.test_service_journey import (  # noqa: F401 (fixtures)
    _auth, _cash, _line, _set_tenant, cafe, client, engine, session_factory,
)

UTC = timezone.utc


def _owner(c):
    return _auth(create_token(business_id=str(c["bid"]), scope="owner", staff_id=str(c["owner"])))


async def test_the_owner_chooses_the_zone_and_every_page_learns_it(client, cafe):
    c = cafe
    sale = (await client.post("/pos/orders", headers=_auth(c["pos"]), json={"lines": [_line(c, item="roti")], "payments": _cash(15000)})).json()
    pair = create_pairing_token(str(c["bid"]))

    async def zones():
        pages = [
            await client.get(f"/pos/business/{pair}"),
            await client.get("/pos/config", headers=_auth(c["pos"])),
            await client.get("/pos/kitchen/board", headers=_auth(c["pos"])),
            await client.get(f"/menu/{c['menu']}"),
            await client.get(f"/pos/orders/{sale['id']}/receipt", headers=_auth(c["pos"])),
            await client.get("/api/business", headers=_owner(c)),
        ]
        assert [p.status_code for p in pages] == [200] * len(pages), [p.text[:120] for p in pages]
        return {p.json()["timezone"] for p in pages}

    assert await zones() == {"Asia/Jakarta"}
    for zone in ("Asia/Jayapura", "Asia/Makassar"):
        assert (await client.patch("/api/business", headers=_owner(c), json={"timezone": zone})).status_code == 200
        assert await zones() == {zone}

    wrong = await client.patch("/api/business", headers=_owner(c), json={"timezone": "Asia/Banjarmasin"})
    assert wrong.status_code == 422 and "WITA" in wrong.json()["detail"]
    assert (await client.patch("/api/business", headers=_auth(c["pos"]), json={"timezone": "Asia/Jakarta"})).status_code in (401, 403)
    assert await zones() == {"Asia/Makassar"}


async def test_the_till_learns_when_the_cafes_day_starts(client, cafe):
    """It calls a shift and a slip of an earlier business day by their day."""
    c = cafe
    assert (await client.get("/pos/config", headers=_auth(c["pos"]))).json()["day_start_hour"] == 0
    assert (await client.patch("/api/business", headers=_owner(c), json={"day_start_hour": 4})).status_code == 200
    assert (await client.get("/pos/config", headers=_auth(c["pos"]))).json()["day_start_hour"] == 4


async def test_changing_the_zone_keeps_the_open_shift_the_bills_and_the_money(client, cafe):
    c, pos = cafe, _auth(cafe["pos"])
    # Half a day away from the start of the café's day, so that the same day goes on in both zones whenever this runs.
    far = (datetime.now(UTC) + timedelta(hours=7 + 12)).hour
    assert (await client.patch("/api/business", headers=_owner(c), json={"day_start_hour": far})).status_code == 200
    await client.post("/pos/shift/open", headers=pos, json={"opening_float": "200000"})
    bill = await _bill(client, c, _line(c, item="roti"))
    await client.post("/pos/orders", headers=pos, json={"lines": [_line(c, item="roti", qty=2)], "payments": _cash(30000)})
    before = (await client.get("/pos/shift", headers=pos)).json()
    assert (await client.patch("/api/business", headers=_owner(c), json={"timezone": "Asia/Makassar"})).status_code == 200
    after = (await client.get("/pos/shift", headers=pos)).json()
    assert after == before and before["status"] == "open"
    [still] = [o for o in (await client.get("/pos/active-orders", headers=pos)).json() if o["id"] == bill["id"]]
    assert still["order_no"] == bill["order_no"] and still["placed_at"] == bill["placed_at"]
    # The next number follows on; it does not start over or repeat one.
    more = await _bill(client, c, _line(c, item="roti"), table="Meja 8")
    assert more["order_no"] == "003"


@pytest.mark.parametrize("zone, day_start, now, reports", [
    ("Asia/Jakarta", 0, "2026-12-27T16:30", "2026-12-27T16:30"),     # 23:30: the day itself
    ("Asia/Makassar", 0, "2026-12-27T16:30", "2026-12-27T15:59:59"),  # 00:30: the day that just ended
    ("Asia/Jayapura", 0, "2026-12-27T16:30", "2026-12-27T14:59:59"),  # 01:30
    ("Asia/Makassar", 4, "2026-12-27T16:30", "2026-12-27T16:30"),     # closes after midnight: still that day
])
def test_the_night_reports_on_the_day_that_just_ended(zone, day_start, now, reports):
    at = lambda s: datetime.fromisoformat(s).replace(tzinfo=UTC)
    cafe = SimpleNamespace(timezone=zone, day_start_hour=day_start)
    assert moment_of(cafe, at(now)) == at(reports)


async def test_paper_prints_the_cafes_time(session_factory, cafe):
    at = datetime(2026, 12, 27, 16, 15, tzinfo=UTC)
    async with session_factory() as s:
        assert f"{await _local(s, cafe['bid'], at):%d %H:%M}" == "27 23:15"
        (await s.get(Business, cafe["bid"])).timezone = "Asia/Makassar"
        assert f"{await _local(s, cafe['bid'], at):%d %H:%M}" == "28 00:15"


async def test_a_paper_sale_after_midnight_counts_for_the_cafes_day(client, session_factory, cafe):
    """23:15 WIB is 00:15 WITA: in Banjarmasin that sale is the new day's."""
    c, owner = cafe, _owner(cafe)
    async with session_factory() as s:
        (await s.get(Business, c["bid"])).created_at = datetime.now(UTC) - timedelta(days=9)
        await s.commit()
    await client.patch("/api/business", headers=owner, json={"timezone": "Asia/Makassar"})
    midnight = (datetime.now(UTC) + timedelta(hours=8)).replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(hours=8)
    for minutes in (-15, 15):   # 23:45 and 00:15 in the café, around the midnight two days ago
        r = await client.post("/api/backdated-sales", headers=owner, json={
            "sold_at": (midnight - timedelta(days=2) + timedelta(minutes=minutes)).isoformat(), "staff_id": str(c["sari"]),
            "payment_method": "cash", "note": None, "lines": [{"item_id": str(c["roti"]), "quantity": "1"}]})
        assert r.status_code in (200, 201), r.text
    trend = (await client.get("/api/sales-trend?days=5", headers=owner)).json()
    by_day = {p["date"][:10]: float(p["revenue"]) for p in trend}
    new_day = (midnight + timedelta(hours=8) - timedelta(days=2)).date()
    assert by_day[str(new_day)] == 15000 and by_day[str(new_day - timedelta(days=1))] == 15000


@pytest.mark.parametrize("zone, says", [("Asia/Makassar", "*16.00 WITA*"), ("Asia/Jakarta", "*15.00 WIB*"), ("Asia/Jayapura", "*17.00 WIT*")])
def test_the_assistant_names_only_the_cafes_clock(zone, says):
    from app.ai.gemini import QuotaExhausted
    from app.whatsapp.processor import quota_reply

    said = quota_reply(QuotaExhausted(True, datetime(2026, 12, 28, 8, 0, tzinfo=UTC)), zone=zone)
    assert says in said and sum(said.count(z) for z in ("WIB", "WITA", "WIT ", "WIT*")) == 1
