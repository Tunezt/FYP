"""siap-batal-1 — a bill that is cancelled before it is paid is seen by the owner.

Table 8 ate and left; the cashier cancelled the bill with a reason. It stood in
no list, no approval and no night message, while the warning about cancelling
counted it and sent the owner to a page that did not show it. Now every bill of
which something went to the kitchen stands in Penjualan on the day it was
cancelled, and in no total.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D

import pytest
from sqlalchemy import select, text

from app.ai.tools import get_profit, get_sales_summary
from app.jobs.rules import rule_void_rate
from app.jobs.summary import build_summary
from app.metrics import compute
from app.models import Business, Order, Staff
from app.core.security import create_token, hash_pin
from tests.test_open_bills import _bill, _uid
from tests.test_prep_routing import _owner
from tests.test_service_journey import (  # noqa: F401 (fixtures)
    _auth, _cash, _line, _set_tenant, cafe, client, engine, session_factory,
)


@pytest.fixture
async def budi(session_factory, cafe):  # noqa: F811
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        row = Staff(business_id=cafe["bid"], name="Budi", pin_hash=hash_pin("3456"))
        s.add(row)
        await s.commit()
        return {"id": row.id, "pos": create_token(business_id=str(cafe["bid"]), scope="pos", staff_id=str(row.id))}


async def _cancel(client, c, bill, reason="tamu pergi", pos=None):  # noqa: F811
    r = await client.post(f"/pos/tickets/{bill['id']}/cancel", headers=_auth(pos or c["pos"]), json={"reason": reason} if reason else {})
    assert r.status_code == 200, r.text


async def _page(client, c, query=""):  # noqa: F811
    r = await client.get(f"/api/orders?limit=40{query}", headers=_owner(c))
    assert r.status_code == 200, r.text
    return r.json()


async def _sell(client, c, n=1):  # noqa: F811
    r = await client.post("/pos/orders", headers=_auth(c["pos"]), json={"lines": [_line(c, item="roti", qty=n)], "payments": _cash(15000 * n)})
    assert r.status_code == 201, r.text
    return r.json()


async def _moved(session_factory, c, order_id, *, opened=None, cancelled=None, sold=None):  # noqa: F811
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        if cancelled is not None:
            await s.execute(text("update orders set cart = jsonb_set(cart, '{cancelled,at}', to_jsonb(cast(:at as text))) where id = :i"),
                            {"at": cancelled.isoformat(), "i": order_id})
        if opened or sold:
            await s.execute(text("update orders set sold_at = :at where id = :i"), {"at": opened or sold, "i": order_id})
        await s.commit()


async def test_the_owner_reads_what_was_on_it_how_much_which_table_why_who_and_when(client, session_factory, cafe, budi):  # noqa: F811
    c = cafe
    bill = await _bill(client, c, _line(c, variant="large", mods=["dingin", "shot"], qty=2), _line(c, item="roti"), table="Meja 8")
    before = datetime.now(timezone.utc)
    await _cancel(client, c, bill, "tamu pergi tanpa bayar", pos=budi["pos"])       # Sari opened it, Budi cancelled it
    page = await _page(client, c)
    assert (page["rows"], page["total"], page["days"], page["cancelled_total"]) == ([], 0, {}, 1)
    [seen] = page["cancelled"]
    assert (seen["id"], D(seen["total"]), seen["table_label"], seen["reason"], seen["cancelled_by"], seen["item_count"]) == (
        bill["id"], D(69000), "Meja 8", "tamu pergi tanpa bayar", "Budi", 3)       # 2 x (22.000 + 5.000) + 15.000
    assert before <= datetime.fromisoformat(seen["cancelled_at"]) <= datetime.now(timezone.utc)
    receipt = (await client.get(f"/api/orders/{bill['id']}/receipt", headers=_owner(c))).json()
    assert [(l["name"], l["size"], D(l["quantity"]), D(l["line_total"]), [m["name"] for m in l["modifiers"]]) for l in receipt["lines"]] == [
        ("Americano", "Large", 2, 54000, ["Dingin", "Extra shot"]), ("Roti", None, 1, 15000, [])]
    assert (D(receipt["total"]), receipt["payments"], seen["taken_off"]) == (69000, [], [])
    # The till's own history stays as it was, and so does the page of an older website.
    assert (await client.get("/pos/orders", headers=_auth(c["pos"]))).json()["rows"] == []


async def test_what_the_kitchen_never_had_is_left_out(client, cafe):  # noqa: F811
    c = cafe
    put_aside = await _bill(client, c, _line(c, item="roti"), table="Meja 6", send=False)
    await _cancel(client, c, put_aside, None)
    guest = await client.post(f"/menu/{c['menu']}/orders", json={"lines": [_line(c, item="roti")], "order_type": "takeaway", "guest_name": "Rina"})
    assert guest.status_code == 201, guest.text
    await _cancel(client, c, guest.json(), "tidak datang")
    page = await _page(client, c)
    assert (page["cancelled"], page["cancelled_total"], page["rows"]) == ([], 0, [])


async def test_a_bill_emptied_item_by_item_first_is_not_worth_nothing(client, cafe):  # noqa: F811
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti", qty=2), _line(c, variant="standar", mods=["panas"]), table="Meja 3")
    for name, why in (("Roti", "gosong"), ("Americano", "tumpah")):
        r = await client.post(f"/pos/open-orders/{bill['id']}/lines/{_uid(bill, name)}/cancel", headers=_auth(c["pos"]), json={"reason": why, "rev": bill["rev"]})
        assert r.status_code == 200, r.text
        bill = r.json()
    await _cancel(client, c, bill, None)
    [seen] = (await _page(client, c))["cancelled"]
    assert (D(seen["total"]), seen["item_count"], seen["reason"]) == (D(48000), 3, "tumpah")
    assert [(l["name"], D(l["line_total"]), l["reason"]) for l in seen["taken_off"]] == [("Roti", 30000, "gosong"), ("Americano", 18000, "tumpah")]


async def test_it_is_in_no_total_no_count_and_not_in_whatsapp(client, session_factory, cafe):  # noqa: F811
    c = cafe
    await _sell(client, c, 2)

    async def figures():
        async with session_factory() as s:
            await _set_tenant(s, c["bid"])
            biz = await s.get(Business, c["bid"])
            read = [(await compute(s, biz, m, period="today")).value for m in ("revenue", "transaction_count", "expense_total")]
            whatsapp = [await get_sales_summary(s, biz, {"period": "today"}), await get_profit(s, biz, {"period": "today"})]
        web = [(await client.get(p, headers=_owner(c))).json() for p in ("/api/overview", "/api/sales-trend?days=7", "/api/pnl?months=2")]
        page = await _page(client, c)
        return read, whatsapp, web, page["days"], page["day_details"], page["total"]

    before = await figures()
    await _cancel(client, c, await _bill(client, c, _line(c, item="roti", qty=3), table="Meja 8"))
    assert await figures() == before
    assert (await _page(client, c))["cancelled_total"] == 1


async def test_its_day_is_the_day_it_was_cancelled(client, session_factory, cafe):  # noqa: F811
    """Opened yesterday, cancelled this morning: last night's message is out already, tonight's names it."""
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"), table="Meja 8")
    await _cancel(client, c, bill)
    noon = datetime(2026, 9, 10, 5, tzinfo=timezone.utc)
    await _moved(session_factory, c, bill["id"], opened=noon - timedelta(days=1), cancelled=noon)
    assert (await _page(client, c, "&since=2026-09-10&until=2026-09-10"))["cancelled_total"] == 1
    for other in ("2026-09-09", "2026-09-11"):
        page = await _page(client, c, f"&since={other}&until={other}")
        assert (page["cancelled"], page["cancelled_total"]) == ([], 0)
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        assert await build_summary(s, biz, noon - timedelta(hours=20)) is None
        assert "1 tagihan, Rp 15.000" in await build_summary(s, biz, noon + timedelta(hours=9))


async def test_every_one_stands_on_exactly_one_page_between_the_sales_of_its_time(client, session_factory, cafe):  # noqa: F811
    c = cafe
    start = datetime(2026, 9, 10, 3, tzinfo=timezone.utc)
    for n in range(5):
        await _moved(session_factory, c, (await _sell(client, c))["id"], sold=start + timedelta(hours=n))
    gone = []
    for n, minutes in enumerate((-30, 30, 90, 91, 200, 300)):
        bill = await _bill(client, c, _line(c, item="roti"), table=f"Meja {n + 1}")
        await _cancel(client, c, bill, f"alasan {n}")
        await _moved(session_factory, c, bill["id"], opened=start - timedelta(hours=2), cancelled=start + timedelta(minutes=minutes))
        gone.append(f"alasan {n}")
    seen = []
    for offset in (0, 2, 4):
        r = (await client.get(f"/api/orders?limit=2&offset={offset}", headers=_owner(c))).json()
        assert r["cancelled_total"] == 6
        newest = "9999" if not offset else last
        last = r["rows"][-1]["sold_at"]
        times = [b["cancelled_at"] for b in r["cancelled"]]
        assert times == sorted(times, reverse=True) and all(t < newest for t in times)
        assert offset == 4 or all(t >= last for t in times)
        seen += [b["reason"] for b in r["cancelled"]]
    assert seen == gone[::-1]


async def test_the_warnings_count_can_be_found_one_by_one(client, session_factory, cafe, budi):  # noqa: F811
    """"9 dari 50": paid ones that were voided and bills cancelled before payment, under the name in the warning."""
    c = cafe
    for n in range(20):
        await _sell(client, c)
    for n in range(4):                              # Sari opened them all; Budi cancelled three
        await _cancel(client, c, await _bill(client, c, _line(c, item="roti"), table=f"Meja {n}"), pos=budi["pos"] if n < 3 else None)
    await _cancel(client, c, await _bill(client, c, _line(c, item="roti"), table="Meja 9", send=False), None, pos=budi["pos"])   # noise
    async with session_factory() as s:              # Budi's own sales: ten, one of them voided afterwards
        await _set_tenant(s, c["bid"])
        ids = (await s.execute(select(Order.id).where(Order.status == "completed").order_by(Order.sold_at).limit(10))).scalars().all()
        await s.execute(text("update orders set staff_id = :b where id = any(:ids)"), {"b": budi["id"], "ids": ids})
        await s.commit()
    r = await client.post(f"/api/orders/{ids[0]}/void", headers=_owner(c), json={"manager_pin": "1234", "note": "salah"})
    assert r.status_code == 200, r.text
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        import app.jobs.rules as rules

        old = rules.VOID_MIN_ORDERS, rules.VOID_MIN
        rules.VOID_MIN_ORDERS, rules.VOID_MIN = 5, 2
        try:
            [alert] = [a for a in await rule_void_rate(s, await s.get(Business, c["bid"])) if a.details["staff_id"] == str(budi["id"])]
        finally:
            rules.VOID_MIN_ORDERS, rules.VOID_MIN = old
    page = await _page(client, c, f"&staff_id={budi['id']}")
    voided = sum(r["status"] == "voided" for r in page["rows"])
    assert (voided, page["cancelled_total"], len(page["cancelled"])) == (1, 3, 3)
    assert alert.message.startswith("Budi membatalkan 4 dari 13 transaksi")
    assert (alert.details["voids"], alert.details["orders"]) == (voided + page["cancelled_total"], page["total"] + page["cancelled_total"])


@pytest.mark.parametrize(("lang", "said"), [
    ("id", "> Dibatalkan sebelum dibayar: 2 tagihan, Rp 45.000 (tidak masuk penjualan)"),
    ("en", "> Cancelled before payment: 2 bills, Rp 45,000 (not in the sales)"),
])
async def test_the_night_message_has_one_line_about_them(client, session_factory, cafe, lang, said):  # noqa: F811
    c = cafe

    async def message():
        async with session_factory() as s:
            await _set_tenant(s, c["bid"])
            biz = await s.get(Business, c["bid"])
            biz.language_preference = lang
            return await build_summary(s, biz)

    await _sell(client, c)
    assert said.split(":")[0] not in await message()
    await _cancel(client, c, await _bill(client, c, _line(c, item="roti"), table="Meja 1"))
    await _cancel(client, c, await _bill(client, c, _line(c, item="roti", qty=2), table="Meja 2"))
    told = await message()
    assert told.count(said) == 1, told
    assert ("Rp 15.000 dari 1 transaksi" if lang == "id" else "Rp 15,000 from 1 order") in told
