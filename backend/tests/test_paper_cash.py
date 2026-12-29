"""siap-batal-2 and -3 — the cash of a paper note, and what the form says about it.

The tablet dies, the cashier sells on paper and the money goes into the same
drawer. Typed in while that shift is still open, it was in no expected cash: at
closing the drawer looked over by exactly that amount. An older day stays out
(tests/test_backdated_sales.py), and so does a drawer that was counted already.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D

import pytest
from sqlalchemy import select

from app.models import Item, Payment, Shift
from app.services.promos import create_promo
from app.services.shifts import cash_summary, close_shift, open_shift, still_open

from tests.test_backdated_sales import _auth, _body, _set_tenant, cafe, client, engine, session_factory  # noqa: F401  (fixtures)

NOW = lambda: datetime.now(timezone.utc)  # noqa: E731


@pytest.fixture
async def drawer(session_factory, cafe):  # noqa: F811
    """Sari's shift, open for three hours, Rp 100.000 in it."""
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        shift = await open_shift(s, cafe["bid"], staff_id=cafe["sari"], opening_float=D(100000), opened_at=NOW() - timedelta(hours=3))
        await s.commit()
        return shift.id


async def _expected(session_factory, c, shift_id):  # noqa: F811
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        shift = await s.get(Shift, shift_id)
        return (await cash_summary(s, shift)).expected_cash, shift.expected_cash, shift.variance


async def _note(client, c, when, **kw):  # noqa: F811
    r = await client.post("/api/backdated-sales", json=_body(c, when, **kw), headers=_auth(c["ownertok"]))
    assert r.status_code == 201, r.text
    return r.json()


async def _count(session_factory, c, shift_id, counted, at=None):  # noqa: F811
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await close_shift(s, await s.get(Shift, shift_id), counted_cash=D(counted), closed_by=c["sari"], closed_at=at)
        await s.commit()


async def test_cash_of_a_note_from_this_shift_is_expected_in_the_drawer(session_factory, client, cafe, drawer):  # noqa: F811
    note = await _note(client, cafe, NOW() - timedelta(hours=1))
    assert note["drawer"] == "open"
    assert (await _expected(session_factory, cafe, drawer))[0] == D("140000.00")     # 100.000 + 2 x 20.000
    await _count(session_factory, cafe, drawer, 140000)
    assert (await _expected(session_factory, cafe, drawer))[1:] == (D("140000.00"), D("0.00"))


@pytest.mark.parametrize(("hours", "kw"), [
    (1, {"payment_method": "qris"}),      # no cash
    (4, {}),                               # before the drawer was opened
    (1, {"staff_id": "owner"}),           # somebody else's sale: not in Sari's drawer
])
async def test_what_did_not_go_into_that_drawer_stays_out(session_factory, client, cafe, drawer, hours, kw):  # noqa: F811
    kw = {k: str(cafe[v]) if k == "staff_id" else v for k, v in kw.items()}
    note = await _note(client, cafe, NOW() - timedelta(hours=hours), **kw)
    assert note["drawer"] is None
    assert (await _expected(session_factory, cafe, drawer))[0] == D("100000.00")


async def test_the_minute_the_drawer_was_opened_is_inside(session_factory, client, cafe):  # noqa: F811
    """A note carries hours and minutes only."""
    minute = (NOW() - timedelta(hours=2)).replace(second=0, microsecond=0)
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        shift = await open_shift(s, cafe["bid"], staff_id=cafe["sari"], opening_float=D(0), opened_at=minute + timedelta(seconds=40))
        await s.commit()
    await _note(client, cafe, minute)
    assert (await _expected(session_factory, cafe, shift.id))[0] == D("40000.00")
    assert (await _note(client, cafe, minute - timedelta(minutes=1)))["drawer"] is None


async def test_a_drawer_that_was_counted_stays_as_it_was_counted(session_factory, client, cafe, drawer):  # noqa: F811
    await _count(session_factory, cafe, drawer, 140000, at=NOW() - timedelta(minutes=30))
    async with session_factory() as s:                # the next shift is open by now
        await _set_tenant(s, cafe["bid"])
        later = await open_shift(s, cafe["bid"], staff_id=cafe["sari"], opening_float=D(50000), opened_at=NOW() - timedelta(minutes=20))
        await s.commit()
    note = await _note(client, cafe, NOW() - timedelta(hours=1))
    assert note["drawer"] == "closed"
    assert await _expected(session_factory, cafe, drawer) == (D("100000.00"), D("100000.00"), D("40000.00"))
    assert (await _expected(session_factory, cafe, later.id))[0] == D("50000.00")


async def _reverse(client, c, note, kind, who):  # noqa: F811
    door, tok = ("/pos", "postok") if who == "till" else ("/api", "ownertok")
    r = await client.post(f"{door}/orders/{note['id']}/{kind}", json={"manager_pin": "1234", "note": "salah ketik"}, headers=_auth(c[tok]))
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("who", ["till", "owner"])
@pytest.mark.parametrize("kind", ["void", "refund"])
async def test_taking_it_back_takes_it_out_of_the_same_drawer(session_factory, client, cafe, drawer, kind, who):  # noqa: F811
    note = await _note(client, cafe, NOW() - timedelta(hours=1))
    await _reverse(client, cafe, note, kind, who)
    assert (await _expected(session_factory, cafe, drawer))[0] == D("100000.00")


@pytest.mark.parametrize(("kind", "left"), [("void", 100000), ("refund", 60000)])
async def test_a_note_of_an_older_day_leaves_todays_drawer_alone_unless_money_is_paid_back(session_factory, client, cafe, drawer, kind, left):  # noqa: F811
    """Cancelled because it was typed wrong: no money moves. Paid back at the till: it comes out of that drawer."""
    note = await _note(client, cafe, NOW() - timedelta(days=2))
    await _reverse(client, cafe, note, kind, "till")
    assert (await _expected(session_factory, cafe, drawer))[0] == D(left)


async def test_taking_it_back_after_the_count_changes_no_count(session_factory, client, cafe, drawer):  # noqa: F811
    note = await _note(client, cafe, NOW() - timedelta(hours=1))
    await _count(session_factory, cafe, drawer, 140000)
    await _reverse(client, cafe, note, "void", "owner")
    assert await _expected(session_factory, cafe, drawer) == (D("140000.00"), D("140000.00"), D("0.00"))
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        assert (await s.execute(select(Payment.shift_id).where(Payment.amount < 0))).scalars().all() == [None]


# ── what the form is told before anything is saved ──────────────────────────


async def _quote(client, c, when, qty="2", **kw):  # noqa: F811
    r = await client.post("/api/backdated-sales/quote", headers=_auth(c["ownertok"]), json={
        "sold_at": when.isoformat(), "lines": [{"item_id": str(c["kopi"]), "quantity": qty}], **kw})
    assert r.status_code == 200, r.text
    return r.json()


async def test_the_form_knows_the_drawer_before_it_saves(session_factory, client, cafe, drawer):  # noqa: F811
    inside, sari = NOW() - timedelta(hours=1), {"staff_id": str(cafe["sari"])}
    assert (await _quote(client, cafe, inside))["drawer"] is None                       # a page from before does not say who or how
    assert (await _quote(client, cafe, inside, **sari, payment_method="qris"))["drawer"] is None
    assert (await _quote(client, cafe, inside, **sari, payment_method="cash"))["drawer"] == "open"
    assert (await _quote(client, cafe, NOW() - timedelta(days=2), **sari, payment_method="cash"))["drawer"] is None
    await _count(session_factory, cafe, drawer, 100000)
    assert (await _quote(client, cafe, inside, **sari, payment_method="cash"))["drawer"] == "closed"


async def test_a_gift_is_named_and_not_called_a_discount(session_factory, client, cafe):  # noqa: F811
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        cookie = Item(business_id=cafe["bid"], name="Kue Kering", unit="pcs", current_stock=D(5), cost_price=D(1000), sell_price=D(30000))
        s.add(cookie)
        await s.flush()
        gift = await create_promo(s, cafe["bid"], name="Beli 2 dapat kue", kind="bonus_item", item_id=cafe["kopi"], bonus_item_id=cookie.id,
                                  max_per_order=1, conditions=[{"kind": "multiples", "quantity": D(2)}])
        off = await create_promo(s, cafe["bid"], name="Potong 5.000", kind="amount_off", item_id=cafe["kopi"], value=D(5000),
                                 conditions=[{"kind": "multiples", "quantity": D(3)}])
        for p in (gift, off):
            p.created_at = NOW() - timedelta(days=5)
        await s.commit()
    when = NOW() - timedelta(hours=1)
    two = await _quote(client, cafe, when)
    assert [(f["name"], D(f["quantity"]), f["promo"]) for f in two["free"]] == [("Kue Kering", 1, "Beli 2 dapat kue")]
    assert (D(two["total"]), D(two["taken_off"]), D(two["promo_total"])) == (40000, 0, 30000)
    three = await _quote(client, cafe, when, qty="3")
    assert (len(three["free"]), D(three["total"]), D(three["taken_off"])) == (1, 55000, 5000)
    one = await _quote(client, cafe, when, qty="1")
    assert (one["free"], D(one["taken_off"]), D(one["total"])) == ([], 0, 20000)


async def test_a_drawer_is_not_counted_while_a_note_is_being_written_into_it(session_factory, cafe, drawer):  # noqa: F811
    """Closing in the same second: it waits until the note is in, so the count holds it. Without that the note
    says its money is in the drawer, and the closing that was just counted knows nothing of it."""
    async with session_factory() as note:
        await _set_tenant(note, cafe["bid"])
        assert await still_open(note, drawer) == drawer
        closing = asyncio.create_task(_count(session_factory, cafe, drawer, 100000))
        done, _ = await asyncio.wait({closing}, timeout=1.5)
        assert not done
        await note.commit()
    await asyncio.wait_for(closing, 20)
    async with session_factory() as s:              # and a drawer that is counted takes nothing more
        await _set_tenant(s, cafe["bid"])
        assert await still_open(s, drawer) is None
