"""A wrongly typed expense can be taken back by the owner (siap-biaya-1).

1.500.000 instead of 150.000 made the profit too low for good. The owner now
cancels it from its row: a second row takes the amount off again on the same
day, nothing is deleted, and every total agrees afterwards: the list, the day,
the filter, the month, the profit, the journal, the balance sheet, WhatsApp, the
night message and the drawer it was paid from.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D

import pytest
from sqlalchemy import func, select, text

from app.ai.periods import business_day, day_bounds
from app.core.security import create_token, hash_pin
from app.jobs.summary import build_summary
from app.metrics import compute
from app.models import Business, CashMovement, Expense, GoodsReceipt, Item, JournalEntry, Shift, Staff
from app.services.cash import record_cash_movement
from app.services.ledger import account_balances
from app.services.orders import OrderLineSpec, PaymentSpec, create_order
from app.services.pending_changes import recorded_lately, same_expenses, typed_expenses_like
from app.services.shifts import cash_summary, close_shift, open_shift
from app.services.statements import balance_sheet, profit_and_loss

from tests.test_dashboard_expenses import (  # noqa: F401  (fixtures)
    INVOICE, _auth, _make_shop, _set_tenant, client, engine, session_factory, shop,
)


async def _spend(client, shop, amount, description="beras", category="bahan baku", **more):
    r = await client.post("/api/expenses", headers=_auth(shop["owner"]),
                          json={"amount": str(amount), "category": category, "description": description, **more})
    assert r.status_code == 201, r.text
    return r.json()


async def _cancel(client, shop, expense_id, reason=None, **headers):
    return await client.post(f"/api/expenses/{expense_id}/cancel", headers=_auth(shop["owner"]) | headers, json={"reason": reason})


async def _page(client, shop, query=""):
    r = await client.get(f"/api/expenses?page=1&page_size=100{query}", headers=_auth(shop["owner"]))
    assert r.status_code == 200, r.text
    return r.json()


async def _books(session_factory, bid):
    async with session_factory() as s:
        await _set_tenant(s, bid)
        balances = await account_balances(s)
        now = datetime.now(timezone.utc) + timedelta(minutes=1)
        sheet = await balance_sheet(s, until=now)
        assert sheet.balances
        pnl = await profit_and_loss(s, since=now - timedelta(days=400), until=now)
        return {k: v for k, v in balances.items() if v}, pnl.net_profit


async def _till(session_factory, bid, *, cash="1500000", close=None):
    """Sari's drawer: 500.000 in it, and `cash` written as spent on ice."""
    async with session_factory() as s:
        await _set_tenant(s, bid)
        sari = Staff(business_id=bid, name="Sari", role="staff", pin_hash=hash_pin("2345"))
        s.add(sari)
        await s.flush()
        shift = await open_shift(s, bid, staff_id=sari.id, opening_float=D(500000))
        move = await record_cash_movement(s, bid, kind="petty_cash", amount=D(cash), reason="es batu", category="operasional", staff_id=sari.id)
        if close is not None:
            await close_shift(s, shift, counted_cash=D(close), closed_by=sari.id)
        await s.commit()
        return shift.id, move.expense_id


# ── every total ─────────────────────────────────────────────────────────────


async def test_every_total_is_as_if_it_was_never_typed(session_factory, client, shop):
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        await create_order(s, business_id=shop["bid"], staff_id=None, payments=[PaymentSpec("cash", D(100000))],
                           lines=[OrderLineSpec(item_id=shop["gula"], quantity=D(1), unit_price=D(100000))])
        await s.commit()
    await _spend(client, shop, 40000, "gas", "listrik")
    books = await _books(session_factory, shop["bid"])
    overview = (await client.get("/api/overview", headers=_auth(shop["owner"]))).json()

    wrong = await _spend(client, shop, 1500000)
    assert (await client.get("/api/overview", headers=_auth(shop["owner"]))).json()["month_expenses"] == 1540000
    r = await _cancel(client, shop, wrong["id"], "salah ketik nol")
    assert r.status_code == 200, r.text
    back = r.json()
    assert D(back["amount"]) == -1500000 and back["cancels"] == wrong["id"]
    assert back["occurred_at"] == wrong["occurred_at"] and back["category"] == "bahan baku"
    assert back["description"] == "Pembatalan: beras (salah ketik nol)"

    page = await _page(client, shop)
    assert (D(page["amount_total"]), page["total"], page["counted"]) == (40000, 3, 1)
    [(_, day)] = page["days"].items()
    assert (D(day["total"]), day["count"]) == (40000, 1)
    assert D((await _page(client, shop, "&category=bahan baku"))["amount_total"]) == 0
    assert (await client.get("/api/overview", headers=_auth(shop["owner"]))).json()["month_net"] == overview["month_net"]
    assert (await client.get("/api/pnl?months=1", headers=_auth(shop["owner"]))).json()[-1]["expenses"] == 40000
    assert await _books(session_factory, shop["bid"]) == books

    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        biz = await s.get(Business, shop["bid"])
        assert (await compute(s, biz, "expense_total", period="this_month")).value == 40000
        night = await build_summary(s, biz)
        assert "Pengeluaran: Rp 40.000" in night and "Laba bersih: *Rp 60.000*" in night
        # The old version adds up the table and knows nothing about cancelling.
        assert (await s.execute(select(func.sum(Expense.amount)))).scalar_one() == 40000


async def test_the_day_of_the_expense_itself_is_put_right(client, shop, session_factory):
    now = datetime.now(timezone.utc)
    day = business_day(now, "Asia/Jakarta", 4) - timedelta(days=40)
    wrong = await _spend(client, shop, 1500000, occurred_on=day.isoformat())
    assert (await _cancel(client, shop, wrong["id"])).status_code == 200
    page = await _page(client, shop, f"&since={day}&until={day}")
    assert page["total"] == 2 and D(page["amount_total"]) == 0
    start, end = day_bounds(day, "Asia/Jakarta", 4)
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        pnl = await profit_and_loss(s, since=start, until=end)
        assert pnl.net_profit == 0 and pnl.expenses == []


async def test_the_list_shows_which_one_is_cancelled_and_its_cancellation_below(client, shop):
    """Three of one past day share the same moment: the pair still stands together."""
    day = (business_day(datetime.now(timezone.utc), "Asia/Jakarta", 4) - timedelta(days=3)).isoformat()
    made = [await _spend(client, shop, 1000 * (i + 1), f"no {i}", occurred_on=day) for i in range(6)]
    for i in (1, 4):
        assert (await _cancel(client, shop, made[i]["id"])).status_code == 200
    rows = (await _page(client, shop))["rows"]
    assert len(rows) == 8
    for i, row in enumerate(rows):
        if row["cancels"]:
            assert rows[i - 1]["id"] == row["cancels"] and rows[i - 1]["cancelled_at"] == row["cancelled_at"]
            assert D(rows[i - 1]["amount"]) == -D(row["amount"]) and not rows[i - 1]["can_cancel"] and not row["can_cancel"]
    assert {r["description"] for r in rows if r["can_cancel"]} == {"no 0", "no 2", "no 3", "no 5"}


# ── once, and only the owner ────────────────────────────────────────────────


async def test_it_is_cancelled_once_from_two_screens_and_after_a_lost_answer(client, shop):
    wrong = await _spend(client, shop, 1500000)
    ref = uuid.uuid4().hex
    first = await _cancel(client, shop, wrong["id"], "salah", **{"X-Client-Ref": ref, "X-Client-Try": "1"})
    again = await _cancel(client, shop, wrong["id"], "salah", **{"X-Client-Ref": ref, "X-Client-Try": "2"})
    assert (first.status_code, again.status_code) == (200, 200) and again.json() == first.json()
    assert again.headers["X-Once"] == "replayed"
    other = await _cancel(client, shop, wrong["id"], **{"X-Client-Ref": uuid.uuid4().hex, "X-Client-Try": "1"})
    assert other.status_code == 409 and other.json()["detail"] == "Pengeluaran ini sudah dibatalkan"
    assert D((await _page(client, shop))["amount_total"]) == 0


async def test_two_screens_at_the_same_moment(client, shop):
    wrong = await _spend(client, shop, 1500000)
    answers = await asyncio.gather(*(_cancel(client, shop, wrong["id"]) for _ in range(5)))
    assert sorted(r.status_code for r in answers) == [200, 409, 409, 409, 409]
    page = await _page(client, shop)
    assert page["total"] == 2 and D(page["amount_total"]) == 0


async def test_the_second_screen_waits_for_the_first(client, shop, session_factory):
    """Without waiting it would run into the row of the first one and end as an error of the database."""
    from app.services.expenses import ExpenseInvalid, cancel_expense

    wrong = uuid.UUID((await _spend(client, shop, 1500000))["id"])
    async with session_factory() as one, session_factory() as two:
        for s in (one, two):
            await _set_tenant(s, shop["bid"])
        biz = await one.get(Business, shop["bid"])
        await cancel_expense(one, biz, wrong)
        second = asyncio.create_task(cancel_expense(two, biz, wrong))
        await asyncio.sleep(0.5)
        assert not second.done()
        await one.commit()
        with pytest.raises(ExpenseInvalid) as said:
            await second
        assert said.value.code == "cancelled"


async def test_a_cancellation_cannot_be_cancelled_and_neither_can_what_is_not_there(client, shop):
    wrong = await _spend(client, shop, 1500000)
    back = (await _cancel(client, shop, wrong["id"])).json()
    assert (await _cancel(client, shop, back["id"])).status_code == 409
    assert (await _cancel(client, shop, uuid.uuid4())).status_code == 404


async def test_only_the_owner_of_this_cafe(client, shop, session_factory):
    wrong = await _spend(client, shop, 1500000)
    other = await _make_shop(session_factory, "Kafe Lain")
    try:
        assert (await _cancel(client, other, wrong["id"])).status_code == 404
        till = create_token(business_id=str(shop["bid"]), scope="pos", staff_id=str(uuid.uuid4()))
        r = await client.post(f"/api/expenses/{wrong['id']}/cancel", headers=_auth(till), json={})
        assert r.status_code in (401, 403)
        assert D((await _page(client, shop))["amount_total"]) == 1500000
    finally:
        async with session_factory() as s:
            await s.delete(await s.get(Business, other["bid"]))
            await s.commit()


# ── a nota that brought stock in ────────────────────────────────────────────


async def test_a_nota_gives_the_money_back_and_leaves_the_stock(client, shop, session_factory):
    lines = [
        {"name": "Gula Aren", "quantity": "3", "unit": "kg", "unit_price": "38000", "line_total": "114000", "item_id": str(shop["gula"])},
        {"name": "Plastik", "quantity": "1", "unit": "pak", "unit_price": "9000", "line_total": "9000"},
    ]
    before, _ = await _books(session_factory, shop["bid"])
    r = await client.post("/api/receipts/confirm", headers=_auth(shop["owner"]), json={
        "image_path": f"{shop['bid']}/{uuid.uuid4()}.jpg", "supplier": "Toko Supply", "total_amount": "123000", "lines": lines})
    assert r.status_code in (200, 201), r.text
    [row] = (await _page(client, shop))["rows"]
    assert row["goods"] == ["Gula Aren"] and row["can_cancel"]

    async def shelf():
        async with session_factory() as s:
            await _set_tenant(s, shop["bid"])
            gula = await s.get(Item, shop["gula"])
            return gula.current_stock, gula.cost_price, (await s.execute(select(func.count(GoodsReceipt.id)))).scalar_one()

    was = await shelf()
    assert (await _cancel(client, shop, row["id"], "nota dobel")).status_code == 200
    assert await shelf() == was
    assert D((await _page(client, shop))["amount_total"]) == 0
    after, _ = await _books(session_factory, shop["bid"])
    # What went into stock is still stock, and still owed; only the 9.000 of plastic is undone.
    assert after["1300"] - before.get("1300", 0) == 114000 and after["2100"] - before.get("2100", 0) == 114000
    assert after.get("1100", 0) == before.get("1100", 0) and "5200" not in after


# ── paid from the drawer ────────────────────────────────────────────────────


async def test_an_open_drawer_expects_the_money_again(client, shop, session_factory):
    books = await _books(session_factory, shop["bid"])
    shift_id, expense_id = await _till(session_factory, shop["bid"])
    [row] = (await _page(client, shop))["rows"]
    assert row["drawer"] == {"cashier": "Sari", "open": True}
    assert (await _cancel(client, shop, expense_id, "salah ketik")).status_code == 200
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        shift = await s.get(Shift, shift_id)
        drawer = await cash_summary(s, shift)
        assert (drawer.cash_in, drawer.cash_out, drawer.expected_cash) == (1500000, 1500000, 500000)
        back = (await s.execute(select(CashMovement).where(CashMovement.kind == "cash_in"))).scalar_one()
        assert back.reason == "Pembatalan: es batu (salah ketik)"
    assert await _books(session_factory, shop["bid"]) == books


async def test_a_counted_drawer_keeps_its_count_and_the_books_keep_the_cash(client, shop, session_factory):
    """1.500.000 written, nothing taken: Sari counted 1.500.000 too much. After the
    cancel neither the cost nor the surplus is left, and Kas is what she counted."""
    books = await _books(session_factory, shop["bid"])
    shift_id, expense_id = await _till(session_factory, shop["bid"], close="500000")
    [row] = (await _page(client, shop))["rows"]
    assert row["drawer"] == {"cashier": "Sari", "open": False}
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        shift = await s.get(Shift, shift_id)
        closed = (shift.expected_cash, shift.counted_cash, shift.variance)
        assert closed == (-1000000, 500000, 1500000)
    assert (await _cancel(client, shop, expense_id)).status_code == 200
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        shift = await s.get(Shift, shift_id)
        assert (shift.expected_cash, shift.counted_cash, shift.variance) == closed
        assert (await s.execute(select(func.count(CashMovement.id)))).scalar_one() == 1
        # The difference goes to the day the drawer was counted, not to today.
        [moved] = (await s.execute(select(JournalEntry.posted_at).where(JournalEntry.event_type == "ShiftClosed", JournalEntry.source_id == expense_id))).scalars()
        assert moved == shift.closed_at
    assert await _books(session_factory, shop["bid"]) == books
    assert D((await _page(client, shop))["amount_total"]) == 0


# ── WhatsApp does not speak of what is cancelled ────────────────────────────


async def test_the_assistant_no_longer_finds_a_cancelled_one(client, shop, session_factory):
    wrong = await _spend(client, shop, 1500000)

    async def found():
        async with session_factory() as s:
            await _set_tenant(s, shop["bid"])
            biz = await s.get(Business, shop["bid"])
            return (len(await same_expenses(s, biz, D(1500000), "beras")), await recorded_lately(s, D(1500000)) is not None,
                    len(await typed_expenses_like(s, D(1500000), None)))

    assert await found() == (1, True, 1)
    await _cancel(client, shop, wrong["id"])
    assert await found() == (0, False, 0)


async def test_nothing_is_deleted_or_changed(client, shop, session_factory):
    wrong = await _spend(client, shop, 1500000)
    q = text("select amount, category, description, occurred_at, created_at from expenses where id = :id")
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        was = (await s.execute(q, {"id": wrong["id"]})).one()
    await _cancel(client, shop, wrong["id"])
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        assert (await s.execute(q, {"id": wrong["id"]})).one() == was
