"""Two people doing the same thing in the same instant (siap-aman). One does it
and has not finished yet, the other starts: that is the order in which every
test here failed before its fix.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import json
import os
import uuid
from decimal import Decimal as D
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from sqlalchemy import event, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.security import create_token, hash_pin
from app.main import app
from app.models import Business, Item, Order, PurchaseOrder, Shift, Staff, Supplier
from app.services.cash import record_cash_movement
from app.services.catalog import ensure_default_variant
from app.services.catalog_import import Workbook, apply_catalog_workbook
from app.services.posting import PostingFailed
from app.services.orders import OrderLineSpec, OrderNotReversible, PaymentSpec, _reverse, create_order
from app.services.purchasing import PoLineSpec, PurchaseOrderInvalid, cancel, create_purchase_order, lines_of, mark_ordered
from app.services.receipts import commit_parse
from app.services.receiving import GrLineSpec, ReceivingInvalid, receive_goods
from app.services.shifts import ShiftInvalid, close_shift, current_shift, open_shift
from app.services.promos import create_promo
from app.services.stock import add_stock, hold_stock, open_item_stock, set_absolute_stock
from app.services.stock_import import apply_stock_template

from tests.conftest import seed_books

DB_URL = os.getenv("INTEGRATION_DATABASE_URL")


@pytest.fixture
async def factory():
    if not DB_URL:
        pytest.fail("INTEGRATION_DATABASE_URL unset — local Postgres is not configured (roadmap §2)")
    engine = create_async_engine(DB_URL, connect_args={"statement_cache_size": 0})
    yield async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    await engine.dispose()


async def _tenant(s, bid):
    await s.execute(text("select set_config('app.current_business_id', :b, true)"), {"b": str(bid)})


@pytest.fixture
async def shop(factory):
    async with factory() as s:
        biz = Business(name="Kafe Barengan", owner_phone=f"62845{uuid.uuid4().int % 10**8:08d}")
        s.add(biz)
        await s.commit()
        bid = biz.id
    async with factory() as s:
        await _tenant(s, bid)
        await seed_books(s, bid)
        owner = Staff(business_id=bid, name="Bu Ratna", role="owner", pin_hash=hash_pin("1234"))
        sari = Staff(business_id=bid, name="Sari", role="staff", pin_hash=hash_pin("2345"))
        kopi, teh = (Item(business_id=bid, name=n, unit="cup", current_stock=D(50), cost_price=D(8000), sell_price=D(20000))
                     for n in ("Kopi", "Teh"))
        supplier = Supplier(business_id=bid, name="Toko Maju")
        s.add_all([owner, sari, kopi, teh, supplier])
        await s.flush()
        for item in (kopi, teh):
            await open_item_stock(s, item, unit_cost=item.cost_price)
            await ensure_default_variant(s, item)
        await s.commit()
        c = SimpleNamespace(bid=bid, owner=owner.id, sari=sari.id, kopi=kopi.id, teh=teh.id, supplier=supplier.id)

    class Till:
        """A session of this café: `async with c.till() as s`."""
        def __init__(self):
            self.s = factory()

        async def __aenter__(self):
            await _tenant(self.s, bid)
            return self.s

        async def __aexit__(self, *_):
            await self.s.close()

    c.till = Till
    yield c
    async with factory() as s:
        await s.delete(await s.get(Business, bid))
        await s.commit()


async def _sell(s, c, *items):
    return await create_order(
        s, business_id=c.bid, staff_id=c.sari, lines=[OrderLineSpec(item_id=i, quantity=D(1)) for i in items],
        payments=[PaymentSpec(method="cash", amount=D(20000) * len(items))],
    )


async def _after(first, waiting):
    """Let `waiting` start and get as far as it can, then let the first finish."""
    task = asyncio.ensure_future(waiting)
    await asyncio.sleep(0.4)
    await first.commit()
    return await task


async def _stock(c, item):
    async with c.till() as s:
        return tuple((await s.execute(text(
            "select current_stock, (select sum(qty_delta) from stock_movements where item_id = i.id) from items i where id = :i"
        ), {"i": item})).one())


async def test_a_sale_and_money_into_the_drawer_both_reach_the_books(shop):
    c = shop
    async with c.till() as a, c.till() as b:
        await _sell(a, c, c.kopi)
        await _after(a, record_cash_movement(b, c.bid, kind="cash_in", amount=D(50000), reason="receh", staff_id=c.sari))
        await b.commit()
    async with c.till() as s:
        numbers = (await s.execute(text("select entry_no from journal_entries order by 1"))).scalars().all()
    assert numbers == list(range(1, len(numbers) + 1)) and len(numbers) >= 2


async def test_the_same_two_dishes_in_opposite_order_both_sell(shop):
    c = shop

    async def one(*items):
        async with c.till() as s:
            await _sell(s, c, *items)
            await s.commit()

    for _ in range(3):
        await asyncio.gather(*[one(*pair) for pair in ((c.kopi, c.teh), (c.teh, c.kopi)) * 4])
    assert await _stock(c, c.kopi) == await _stock(c, c.teh) == (D("26.000"), D("26.000"))


async def test_the_free_item_is_taken_together_with_what_earns_it(shop):
    """Taken later, after the paid dish, it could be in the hands of a stock count that waits for that dish."""
    async with shop.till() as s:
        await create_promo(s, shop.bid, name="Beli kopi gratis teh", kind="bonus_item", item_id=shop.kopi, bonus_item_id=shop.teh)
        await s.commit()
    async with shop.till() as sale, shop.till() as other:
        await hold_stock(sale, [shop.kopi])
        free = (await other.execute(text("select name from items for no key update skip locked"))).scalars().all()
        assert free == []


async def test_a_drawer_opens_once_and_closes_once(shop):
    c = shop
    async with c.till() as a, c.till() as b:
        await open_shift(a, c.bid, staff_id=c.sari, opening_float=D(100000))
        with pytest.raises(ShiftInvalid) as e:
            await _after(a, open_shift(b, c.bid, staff_id=c.sari, opening_float=D(100000)))
        assert e.value.code == "already_open"
    async with c.till() as a, c.till() as b:
        shift, same = await current_shift(a, c.sari), await current_shift(b, c.sari)
        await close_shift(a, shift, counted_cash=D(90000), closed_by=c.sari)
        with pytest.raises(ShiftInvalid) as e:
            await _after(a, close_shift(b, same, counted_cash=D(90000), closed_by=c.sari))
        assert e.value.code == "closed"
    async with c.till() as s:
        assert (await s.execute(text("select count(*) from journal_entries where source_type = 'shift'"))).scalar_one() == 1


async def test_four_shifts_closed_at_the_same_moment_all_close(shop):
    """Each posts its difference to the books, with a number of its own (putus-cek3, 6)."""
    c = shop
    async with c.till() as s:
        people = [Staff(business_id=c.bid, name=f"Kasir {n}", role="staff", pin_hash="-") for n in range(4)]
        s.add_all(people)
        await s.flush()
        ids = [p.id for p in people]
        for i in ids:
            await open_shift(s, c.bid, staff_id=i, opening_float=D(100000))
        await s.commit()

    async def close(staff_id, counted):
        async with c.till() as s:
            await close_shift(s, await current_shift(s, staff_id), counted_cash=D(counted), closed_by=staff_id)
            await s.commit()

    await asyncio.gather(*[close(i, 90000 + 1000 * n) for n, i in enumerate(ids)])
    async with c.till() as s:
        numbers = (await s.execute(text("select entry_no from journal_entries where source_type = 'shift'"))).scalars().all()
        assert len(set(numbers)) == 4
        assert (await s.execute(text("select count(*) from shifts where status = 'open'"))).scalar_one() == 0


async def test_a_sale_during_the_count_is_in_the_drawer_or_after_it(shop):
    c = shop
    async with c.till() as s:
        shift_id = (await open_shift(s, c.bid, staff_id=c.sari, opening_float=D(100000))).id
        await s.commit()
    # The sale was first: the count waits for it and expects its money.
    async with c.till() as a, c.till() as b:
        shift = await current_shift(b, c.sari)
        await _sell(a, c, c.kopi)
        closed = await _after(a, close_shift(b, shift, counted_cash=D(120000), closed_by=c.sari))
        assert (closed.expected_cash, closed.variance) == (D(120000), D(0))
        # The count was first: the next sale belongs to no closed drawer.
        async with c.till() as d:
            late = await _after(b, _sell(d, c, c.teh))
            await d.commit()
            assert late.order.shift_id is None
    async with c.till() as s:
        assert (await s.get(Shift, shift_id)).expected_cash == D(120000)


async def test_a_sale_is_refunded_once(shop):
    c = shop
    async with c.till() as s:
        order_id = (await _sell(s, c, c.kopi)).order.id
        await s.commit()
    async with c.till() as a, c.till() as b:
        manager_a, manager_b = await a.get(Staff, c.owner), await b.get(Staff, c.owner)
        assert (await b.get(Order, order_id)).status == "completed"
        refund = dict(business_id=c.bid, order_id=order_id, staff_id=c.sari, kind="refund", restock=True, note=None)
        await _reverse(a, manager=manager_a, **refund)
        with pytest.raises(OrderNotReversible):
            await _after(a, _reverse(b, manager=manager_b, **refund))
    assert await _stock(c, c.kopi) == (D("50.000"), D("50.000"))


@pytest.mark.parametrize("change, left", [("in", D("54.000")), ("count", D("30.000"))])
async def test_goods_in_or_a_count_does_not_wipe_out_a_sale(shop, change, left):
    c = shop
    async with c.till() as a, c.till() as b:
        kopi = await b.get(Item, c.kopi)   # read before the sale, written after it
        await _sell(a, c, c.kopi)
        await _after(a, add_stock(b, kopi, D(5), unit_cost=D(8000)) if change == "in"
                     else set_absolute_stock(b, kopi, D(30), reason="opname"))
        await b.commit()
    assert await _stock(c, c.kopi) == (left, left)


async def test_an_order_from_a_supplier_arrives_once_and_has_its_own_number(shop):
    c = shop
    line = [PoLineSpec(item_id=c.kopi, quantity=D(10), unit_cost=D(8000))]
    async with c.till() as a, c.till() as b:
        po = await create_purchase_order(a, c.bid, supplier_id=c.supplier, lines=line)
        other = await _after(a, create_purchase_order(b, c.bid, supplier_id=c.supplier, lines=line))
        await b.commit()
        assert {po.number, other.number} == {1, 2}
    async with c.till() as s:
        ordered = await mark_ordered(s, await s.get(PurchaseOrder, po.id))
        line_id = (await lines_of(s, ordered.id))[0].id
        await s.commit()
    goods = dict(po_id=po.id, lines=[GrLineSpec(item_id=c.kopi, quantity=D(10), unit_cost=D(8000), po_line_id=line_id)])
    async with c.till() as a, c.till() as b:
        assert (await b.get(PurchaseOrder, po.id)).status == "ordered"
        await receive_goods(a, c.bid, **goods)
        with pytest.raises(ReceivingInvalid) as e:
            await _after(a, receive_goods(b, c.bid, **goods))
        assert e.value.code == "po_closed"
    assert await _stock(c, c.kopi) == (D("60.000"), D("60.000"))


@pytest.mark.parametrize("path, body", [
    ("/pos/shift/open", {"opening_float": 1e40}), ("/pos/shift/open", {"opening_float": 1e14}),
    ("/pos/cash", {"kind": "cash_in", "amount": 1e14, "reason": "x"}),
])
async def test_a_number_that_does_not_fit_is_named_not_a_crash(shop, path, body):
    till = {"Authorization": "Bearer " + create_token(business_id=str(shop.bid), scope="pos", staff_id=str(shop.sari))}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        r = await c.post(path, headers=till, json=body)
    assert r.status_code == 422 and "terlalu besar" in r.json()["detail"], r.text


@pytest.mark.parametrize("change", ["Excel count", "stock book photo", "nota", "goods"])
async def test_a_sale_is_never_refused_because_stock_is_being_written(shop, change):
    """Counts and goods came in the order of the sheet, each with its journal entry in
    between; a sale takes stock first and the journal last. Each waited for the other."""
    c = shop
    async with c.till() as s:
        for n in range(6):
            item = Item(business_id=c.bid, name=f"Barang {n}", unit="cup", current_stock=D(500), cost_price=D(8000), sell_price=D(20000))
            s.add(item)
            await s.flush()
            await open_item_stock(s, item, unit_cost=item.cost_price)
            await ensure_default_variant(s, item)
        ids = (await s.execute(text("select id, name from items where name like 'Barang%' order by id"))).all()
        await s.commit()
    down = list(reversed(ids))
    entries = [{"name": name, "quantity": 400, "unit": "cup", "unit_price": 8000} for _, name in down]

    async def write():
        async with c.till() as s:
            business = await s.get(Business, c.bid)
            if change == "Excel count":
                zero = dict.fromkeys(("cost_price", "sell_price", "reorder_threshold"), D(0))
                await apply_stock_template(s, business, [{"name": name, "quantity": D(400), "unit": "cup", **zero} for _, name in down])
            elif change == "goods":
                await receive_goods(s, c.bid, lines=[GrLineSpec(item_id=i, quantity=D(1), unit_cost=D(9000)) for i, _ in down])
            else:
                kind = "stock_ledger" if change == "stock book photo" else "receipt"
                await commit_parse(s, business, {"document_type": kind, "items": entries, "total_amount": 48000}, "r/x.jpg")
            await s.commit()

    async def sell():
        async with c.till() as s:
            await _sell(s, c, *[i for i, _ in ids])
            await s.commit()

    for _ in range(4):
        done = await asyncio.gather(write(), sell(), write(), sell(), sell(), return_exceptions=True)
        assert [d for d in done if d is not None] == []


def _count(name, quantity, **prices):
    return {"name": name, "quantity": D(quantity), "unit": "cup", "cost_price": D(0), "sell_price": D(0), "reorder_threshold": D(0), **prices}


@pytest.mark.parametrize("change", ["Excel count", "catalogue", "stock book photo", "nota", "goods"])
async def test_the_tills_wait_only_for_the_last_moment(shop, monkeypatch, change):
    """However long the list is, the same few questions to the database lie between
    the first thing a sale waits for and the commit; with the database 20 ms away
    five hundred rows used to keep every till waiting for minutes."""
    c = shop
    monkeypatch.setattr("app.services.rag.embed_receipt", AsyncMock())
    async with c.till() as s:
        for n in range(12):
            item = Item(business_id=c.bid, name=f"Barang {n:02d}", unit="cup", current_stock=D(500), cost_price=D(8000), sell_price=D(20000))
            s.add(item)
            await s.flush()
            await open_item_stock(s, item, unit_cost=item.cost_price)
            await ensure_default_variant(s, item)
        ids = (await s.execute(text("select id, name from items where name like 'Barang%' order by name"))).all()
        await s.commit()

    async def asked_while_held(rows, quantity):
        asked = []
        async with c.till() as s:
            engine = s.bind.sync_engine
            listen = lambda conn, cur, statement, *_: asked.append(statement)
            business = await s.get(Business, c.bid)
            event.listen(engine, "before_cursor_execute", listen)
            try:
                if change == "Excel count":
                    await apply_stock_template(s, business, [_count(name, quantity, sell_price=D(21000)) for _, name in rows])
                elif change == "catalogue":
                    await apply_catalog_workbook(s, business, Workbook(
                        items=[{"row": 2, "at": "Barang, baris 2", "raw": {"quantity": quantity, "reorder_threshold": 0},
                                **_count(name, quantity, cost_price=D(9000))} for _, name in rows],
                        variants=[{"row": 2, "item": name, "name": "Standar", "sell_price": 22000 + quantity, "cost_price": "", "sku": "", "is_default": "ya"} for _, name in rows],
                        modifiers=[{"row": 2, "item": name, "group": "Gula", "selection": "single", "is_required": "", "name": "Normal", "price_delta": 0, "is_default": ""} for _, name in rows]))
                elif change == "goods":
                    await receive_goods(s, c.bid, lines=[GrLineSpec(item_id=i, quantity=D(1), unit_cost=D(9000)) for i, _ in rows])
                else:
                    kind = "stock_ledger" if change == "stock book photo" else "receipt"
                    entries = [{"name": name, "quantity": quantity, "unit": "cup", "unit_price": 8000} for _, name in rows]
                    await commit_parse(s, business, {"document_type": kind, "items": entries, "total_amount": 0}, "r/x.jpg")
            finally:
                event.remove(engine, "before_cursor_execute", listen)
            await s.commit()
        held = next(n for n, q in enumerate(asked) if "FOR NO KEY UPDATE" in q or "UPDATE items" in q or "'journal" in q)
        return len(asked) - held

    few, many = await asked_while_held(ids[:2], 400), await asked_while_held(ids, 390)
    assert few == many <= 12
    for i, _ in ids:
        stock, moved = await _stock(c, i)
        assert stock == moved
    async with c.till() as s:
        numbers = (await s.execute(text("select entry_no from journal_entries order by entry_no"))).scalars().all()
        assert numbers == list(range(1, len(numbers) + 1))


async def test_two_imports_at_once_make_every_item_once(shop):
    c = shop

    names = [f"Baru {n}" for n in range(8)]
    async with c.till() as a, c.till() as b:
        one, two = await a.get(Business, c.bid), await b.get(Business, c.bid)
        await apply_stock_template(a, one, [_count(n, 30, cost_price=D(1000)) for n in names])
        await _after(a, apply_stock_template(b, two, [_count(n.upper(), 20) for n in reversed(names)]))
        await b.commit()
    async with c.till() as s:
        rows = (await s.execute(text(
            "select lower(i.name), count(distinct i.id), min(i.current_stock), sum(m.qty_delta) from items i join stock_movements m on m.item_id = i.id"
            " where lower(i.name) like 'baru%' group by lower(i.name)"))).all()
        numbers = (await s.execute(text("select entry_no from journal_entries order by entry_no"))).scalars().all()
    assert len(rows) == 8 and all(count == 1 and stock == moved for _, count, stock, moved in rows), rows
    assert {stock for _, _, stock, _ in rows} == {D(20)}
    assert numbers == list(range(1, len(numbers) + 1))


async def test_a_long_count_is_written_whole_or_not_at_all(shop):
    """The same item twice counts one after the other, a difference is valued at the
    cost before the sheet's new one, and a journal that refuses takes all of it back."""
    c = shop
    sheet = [_count("Kopi", 40, cost_price=D(9000)), _count("Teh", 60), _count("kopi", 45), _count("Baru", 5, cost_price=D(100))]
    async with c.till() as s:
        await s.execute(text("update posting_rules set is_active = false where event_type = 'StockCounted'"))
        await s.commit()
    async with c.till() as s:
        with pytest.raises(PostingFailed):
            await apply_stock_template(s, await s.get(Business, c.bid), sheet)
        await s.rollback()
    assert await _stock(c, c.kopi) == await _stock(c, c.teh) == (D(50), D(50))
    async with c.till() as s:
        assert (await s.execute(text("select count(*) from items where name = 'Baru'"))).scalar_one() == 0
        await s.execute(text("update posting_rules set is_active = true where event_type = 'StockCounted'"))
        await s.commit()
    async with c.till() as s:
        result = await apply_stock_template(s, await s.get(Business, c.bid), sheet)
        await s.commit()
    assert (result["items_created"], result["items_updated"]) == (["Baru"], ["Kopi", "Teh", "Kopi"])
    assert await _stock(c, c.kopi) == (D(45), D(45)) and await _stock(c, c.teh) == (D(60), D(60))
    async with c.till() as s:
        booked = (await s.execute(text(
            "select e.memo, max(l.debit) from journal_entries e join journal_lines l on l.entry_id = e.id where e.event_type = 'StockCounted' group by e.id order by e.entry_no"))).all()
        assert [tuple(b) for b in booked] == [
            ("selisih opname Kopi: -10.000 cup", D(80000)), ("selisih opname Teh: +10.000 cup", D(80000)), ("selisih opname Kopi: +5.000 cup", D(45000))]
        assert (await s.execute(text("select i.cost_price, v.cost_price, v.sell_price from items i join item_variants v on v.item_id = i.id where i.id = :i"),
                                {"i": c.kopi})).one() == (D(9000), D(9000), D(20000))


async def test_a_purchase_is_not_cancelled_while_its_goods_come_in(shop):
    c = shop
    async with c.till() as s:
        po = await create_purchase_order(s, c.bid, supplier_id=c.supplier, lines=[PoLineSpec(item_id=c.kopi, quantity=D(10), unit_cost=D(8000))])
        await mark_ordered(s, po)
        line_id = (await lines_of(s, po.id))[0].id
        await s.commit()
    async with c.till() as a, c.till() as b:
        same = await b.get(PurchaseOrder, po.id)
        assert same.status == "ordered"                          # read before the goods arrive
        await receive_goods(a, c.bid, po_id=po.id, lines=[GrLineSpec(item_id=c.kopi, quantity=D(4), unit_cost=D(8000), po_line_id=line_id)])
        with pytest.raises(PurchaseOrderInvalid):
            await _after(a, cancel(b, same))
    async with c.till() as s:
        assert (await s.get(PurchaseOrder, po.id)).status == "partially_received"


async def test_two_people_in_each_others_way_get_a_sentence(shop):
    """A real deadlock, through the handler the app has for it."""
    c = shop
    async with c.till() as a, c.till() as b:
        lock = text("select 1 from items where id = :i for update")
        await a.execute(lock, {"i": c.kopi})
        await b.execute(lock, {"i": c.teh})
        done = await asyncio.gather(a.execute(lock, {"i": c.teh}), b.execute(lock, {"i": c.kopi}), return_exceptions=True)
        refused = [d for d in done if isinstance(d, DBAPIError)]
    assert len(refused) == 1
    answer = await app.exception_handlers[DBAPIError](None, refused[0])
    assert answer.status_code == 409 and json.loads(answer.body) == {"detail": "Lagi dipakai barengan, coba sekali lagi"}
