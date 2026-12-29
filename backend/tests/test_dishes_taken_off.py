"""siap-batal-rapi — every amount that was ordered, made and then not paid is in the owner's sight.

A dish can leave a bill by itself, with a reason, after the kitchen had it. When
the rest of that bill was cancelled too, its amount used to hold only the rest;
when the rest was paid, the owner saw the dish nowhere. And a day in the list
said "0 transaksi" when only a cancelled bill of it stood on the page.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D

import pytest
from sqlalchemy import select

from app.jobs.summary import build_summary
from app.models import Business, Order
from app.services.promos import create_promo
from tests.test_cancelled_bills import _cancel, _moved, _page, _sell, budi  # noqa: F401  (fixture)
from tests.test_kitchen_bills import _cancel_item, _settle
from tests.test_open_bills import _bill
from tests.test_prep_routing import _owner
from tests.test_service_journey import (  # noqa: F401 (fixtures)
    _auth, _line, _set_tenant, cafe, client, engine, session_factory,
)


async def _night(session_factory, c, lang="id"):  # noqa: F811
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        biz.language_preference = lang
        return await build_summary(s, biz)


async def _typed(client, c, bill, *lines):  # noqa: F811
    """What is on the bill besides the sent items: typed, and not sent."""
    r = await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]), json={"rev": bill["rev"], "lines": list(lines)})
    assert r.status_code == 200, r.text
    return r.json()


async def _receipt(client, c, order_id):  # noqa: F811
    return (await client.get(f"/api/orders/{order_id}/receipt", headers=_owner(c))).json()


# ── A cancelled bill is worth everything that was ordered on it ─────────────


async def test_what_was_taken_off_first_is_in_the_amount_everywhere(client, session_factory, cafe):  # noqa: F811
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti", qty=3), _line(c, variant="standar", mods=["panas"]), table="Meja 77")
    bill = await _cancel_item(client, c, bill, "Roti", "salah meja")
    await _cancel(client, c, bill, "sisa")
    [seen] = (await _page(client, c))["cancelled"]
    assert (D(seen["total"]), seen["item_count"], seen["reason"]) == (D(63000), 4, "sisa")      # 3 x 15.000 + 18.000
    # The opened row adds up to the same number: what was left on it, and what came off before.
    receipt = await _receipt(client, c, bill["id"])
    assert D(receipt["total"]) + sum(D(l["line_total"]) for l in seen["taken_off"]) == D(seen["total"])
    assert "> Dibatalkan sebelum dibayar: 1 tagihan, Rp 63.000 (tidak masuk penjualan)" in await _night(session_factory, c)


async def test_some_of_a_line_taken_off_counts_once(client, cafe):  # noqa: F811
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti", qty=3), table="Meja 5")
    uid = bill["lines"][0]["uid"]
    r = await client.post(f"/pos/open-orders/{bill['id']}/lines/{uid}/cancel", headers=_auth(c["pos"]), json={"reason": "gosong", "rev": bill["rev"], "quantity": "2"})
    assert r.status_code == 200, r.text
    await _cancel(client, c, r.json())
    [seen] = (await _page(client, c))["cancelled"]
    assert (D(seen["total"]), seen["item_count"]) == (D(45000), 3)


# ── What the kitchen never had, on an opened cancelled bill ─────────────────


async def test_an_opened_bill_says_what_never_went_to_the_kitchen(client, cafe):  # noqa: F811
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"), table="Meja 8")
    bill = await _typed(client, c, bill, _line(c, variant="large", mods=["dingin"]))
    await _cancel(client, c, bill)
    assert [(l["name"], l["not_sent"]) for l in (await _receipt(client, c, bill["id"]))["lines"]] == [("Roti", False), ("Americano", True)]
    [seen] = (await _page(client, c))["cancelled"]
    assert (D(seen["total"]), seen["item_count"]) == (D(37000), 2)         # everything that was ordered, as before
    # A paid bill's receipt never says so.
    sold = await _sell(client, c)
    assert [l["not_sent"] for l in (await _receipt(client, c, sold["id"]))["lines"]] == [False]


async def test_a_free_item_counts_as_sent_only_when_it_went_out(client, session_factory, cafe):  # noqa: F811
    c = cafe
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await create_promo(s, c["bid"], name="Beli kopi gratis roti", kind="bonus_item", item_id=c["americano"], bonus_item_id=c["roti"])
        await s.commit()
    coffee = _line(c, variant="standar", mods=["panas"])
    bill = await _bill(client, c, coffee, table="Meja 2")
    bill = await _typed(client, c, bill, coffee)
    await _cancel(client, c, bill)

    async def said():
        return [(l["name"], D(l["quantity"]), D(l["line_total"]), l["not_sent"]) for l in (await _receipt(client, c, bill["id"]))["lines"]]

    assert await said() == [("Americano", 1, 18000, False), ("Americano", 1, 18000, True), ("Roti", 1, 15000, False), ("Roti", 1, 15000, True)]
    async with session_factory() as s:       # a bill of a version that did not note which gifts went out: nothing is claimed
        await _set_tenant(s, c["bid"])
        order = (await s.execute(select(Order))).scalars().one()
        order.cart = {k: v for k, v in order.cart.items() if k != "free"}
        await s.commit()
    assert (await said())[2:] == [("Roti", 2, 30000, False)]


# ── A dish cancelled off a bill that is then paid ───────────────────────────


async def test_a_dish_cancelled_off_a_paid_bill_stands_on_that_bill(client, cafe, budi):  # noqa: F811
    c = cafe
    before = datetime.now(timezone.utc)
    bill = await _bill(client, c, _line(c, item="roti", qty=2), _line(c, variant="large", mods=["dingin", "shot"]), table="Meja 8")
    uid = next(l["uid"] for l in bill["lines"] if l["name"] == "Americano")
    r = await client.post(f"/pos/open-orders/{bill['id']}/lines/{uid}/cancel", headers=_auth(budi["pos"]), json={"reason": "tumpah", "rev": bill["rev"]})
    assert r.status_code == 200, r.text
    await _settle(client, c, r.json(), 30000)
    plain = await _sell(client, c)
    page = await _page(client, c)
    rows = {row["id"]: row for row in page["rows"]}
    assert (rows[plain["id"]]["taken_off"], page["cancelled"]) == ([], [])
    [off] = rows[bill["id"]]["taken_off"]
    assert (off["name"], off["size"], D(off["quantity"]), D(off["line_total"]), off["modifiers"], off["reason"], off["by"]) == (
        "Americano", "Large", 1, 27000, ["Dingin", "Extra shot"], "tumpah", "Budi")
    assert before <= datetime.fromisoformat(off["at"]) <= datetime.now(timezone.utc)
    # In no number: the bill, its items and the day are what was paid.
    assert (D(rows[bill["id"]]["total"]), rows[bill["id"]]["item_count"]) == (D(30000), 2)
    [day] = page["days"].values()
    assert (day["count"], D(day["total"])) == (2, D(45000))
    # The till's own list is as it was.
    till = (await client.get("/pos/orders", headers=_auth(c["pos"]))).json()["rows"]
    assert len(till) == 2 and not any("taken_off" in row for row in till)


async def test_taking_off_what_was_never_sent_is_ordinary_typing(client, session_factory, cafe):  # noqa: F811
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"), table="Meja 8")
    bill = await _typed(client, c, bill, _line(c, variant="large", mods=["dingin"]))
    await _settle(client, c, await _typed(client, c, bill), 15000)
    [row] = (await _page(client, c))["rows"]
    assert row["taken_off"] == []
    assert "Dibatalkan" not in await _night(session_factory, c)


@pytest.mark.parametrize(("lang", "alone", "both"), [
    ("id", "> Dibatalkan sebelum dibayar: 1 item, Rp 18.000 (tidak masuk penjualan)",
     "> Dibatalkan sebelum dibayar: 1 tagihan dan 1 item dari tagihan lain, Rp 33.000 (tidak masuk penjualan)"),
    ("en", "> Cancelled before payment: 1 item, Rp 18,000 (not in the sales)",
     "> Cancelled before payment: 1 bill and 1 item from other bills, Rp 33,000 (not in the sales)"),
])
async def test_the_night_message_says_it_in_the_same_line(client, session_factory, cafe, lang, alone, both):  # noqa: F811
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"), _line(c, variant="standar", mods=["panas"]), table="Meja 1")
    bill = await _cancel_item(client, c, bill, "Americano", "tumpah")
    await _settle(client, c, bill, 15000)
    told = await _night(session_factory, c, lang)
    assert alone in told.split("\n"), told
    await _cancel(client, c, await _bill(client, c, _line(c, item="roti"), table="Meja 2"))
    told = await _night(session_factory, c, lang)
    assert both in told.split("\n"), told
    assert ("Rp 15.000 dari 1 transaksi" if lang == "id" else "Rp 15,000 from 1 order") in told
    # The bill was paid on another day: its dish is told with it, there.
    await _moved(session_factory, c, bill["id"], sold=datetime.now(timezone.utc) - timedelta(days=3))
    assert ("item" not in (await _night(session_factory, c, lang)).split("\n> Dibatalkan" if lang == "id" else "\n> Cancelled")[1].split("\n")[0])


# ── Every day in the list says its whole number, wherever a page ends ───────


async def test_a_day_keeps_its_number_when_only_its_cancelled_bill_is_on_the_page(client, session_factory, cafe):  # noqa: F811
    c = cafe
    first = datetime(2026, 9, 10, 3, tzinfo=timezone.utc)
    for at in (first, first + timedelta(hours=1), first + timedelta(hours=2), first - timedelta(days=1)):
        await _moved(session_factory, c, (await _sell(client, c))["id"], sold=at)
    bill = await _bill(client, c, _line(c, item="roti"), table="Meja 9")
    await _cancel(client, c, bill, "pagi")
    await _moved(session_factory, c, bill["id"], opened=first - timedelta(hours=1), cancelled=first - timedelta(minutes=20))   # before that day's first sale
    whole = {}
    for size in (1, 2, 3, 4):
        found = 0
        for offset in range(0, 4, size):
            page = (await client.get(f"/api/orders?limit={size}&offset={offset}", headers=_owner(c))).json()
            shown = {row["sold_at"][:10] for row in page["rows"]} | {b["cancelled_at"][:10] for b in page["cancelled"]}
            assert shown <= page["days"].keys(), (size, offset)
            for day, said in page["days"].items():
                assert whole.setdefault(day, said) == said, (size, offset, day)
            found += len(page["cancelled"])
        assert found == 1
    assert {d: (v["count"], D(v["total"])) for d, v in whole.items()} == {"2026-09-10": (3, D(45000)), "2026-09-09": (1, D(15000))}
