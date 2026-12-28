"""The till, the kitchen screen and the database (siap-cepat): how often is asked, and what travels.

The database is some milliseconds away, so the number of questions is what
people wait for; it does not depend on how busy the computer of the test is.
"""
import asyncio
import re
import uuid
from contextlib import contextmanager
from decimal import Decimal as D

import httpx
import pytest
from sqlalchemy import event, select, text

from app.core import db
from app.core.config import get_settings
from app.core.db import plain_session
from app.core.security import create_menu_token, create_token
from app.main import app
from app.models import Customer, Item, ItemVariant, Modifier, ModifierGroup, RecipeLine
from app.services.catalog import ensure_default_variant, update_variant
from app.services.points import ensure_loyalty_settings
from app.services.shifts import open_shift
from app.services.stock import add_stock, hold_stock, open_item_stock
from app.services.vouchers import create_vouchers
from tests.test_same_instant import factory, shop  # noqa: F401  (fixtures)

# ── a sale does not ask more for a longer bill ──────────────────────────────


@pytest.fixture
async def cafe(shop):  # noqa: F811
    """The café of `test_same_instant` with six more dishes: two made of the coffee, two with a choice of options."""
    async with shop.till() as s:
        ids = []
        for n in range(6):
            item = Item(business_id=shop.bid, name=f"Menu {n}", unit="porsi", current_stock=D(500), cost_price=D(8000), sell_price=D(20000))
            s.add(item)
            await s.flush()
            await open_item_stock(s, item, unit_cost=item.cost_price)
            size = await ensure_default_variant(s, item)
            if n < 2:
                s.add(RecipeLine(business_id=shop.bid, variant_id=size.id, component_item_id=shop.kopi, quantity=D("0.5")))
            elif n < 4:
                group = ModifierGroup(business_id=shop.bid, item_id=item.id, name="Pedas")
                s.add(group)
                await s.flush()
                s.add(Modifier(business_id=shop.bid, group_id=group.id, name="Pedas", price_delta=D(0)))
            ids.append(item.id)
        await open_shift(s, shop.bid, staff_id=shop.sari, opening_float=D(0))
        await s.commit()
    shop.menu = ids
    shop.headers = {"Authorization": "Bearer " + create_token(business_id=str(shop.bid), scope="pos", staff_id=str(shop.sari))}
    yield shop


@contextmanager
def _asked():
    """What the server asks the database meanwhile."""
    asked = []
    listen = lambda conn, cur, statement, *_: asked.append(statement)
    event.listen(db.engine.sync_engine, "before_cursor_execute", listen)
    try:
        yield asked
    finally:
        event.remove(db.engine.sync_engine, "before_cursor_execute", listen)


def _client(c):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", headers=c.headers)


def _lines(ids):
    return [{"item_id": str(i), "quantity": 1} for i in ids]


async def _pay(client, ids, **more):
    body = {"lines": _lines(ids), "order_type": "takeaway", "client_ref": uuid.uuid4().hex, **more}
    due = D((await client.post("/pos/quote", json={k: v for k, v in body.items() if k != "client_ref"})).json()["total"])
    sent = {**body, "payments": [{"method": "cash", "amount": str(due), "tendered": str(due)}]}
    r = await client.post("/pos/orders", json=sent)
    assert r.status_code == 201, r.text
    return r.json()


async def test_a_long_bill_costs_no_more_questions_than_a_short_one(cafe):
    """Each question goes to the database and back, with the dishes held: twenty of them for every
    further dish made twelve tills selling the same coffee wait for a quarter of a minute."""
    async with _client(cafe) as till:
        await _pay(till, cafe.menu)     # the first of the day also makes the day's number
        asked = {}
        for n in (1, 6):
            ids = cafe.menu[1:2] if n == 1 else cafe.menu
            with _asked() as asked["quote", n]:
                await till.post("/pos/quote", json={"lines": _lines(ids), "order_type": "takeaway"})
            body = {"lines": _lines(ids), "order_type": "takeaway", "client_ref": uuid.uuid4().hex,
                    "payments": [{"method": "cash", "amount": 20000 * n, "tendered": 20000 * n}]}
            with _asked() as asked["sale", n]:
                sold = await till.post("/pos/orders", json=body)
            assert sold.status_code == 201, sold.text
            with _asked() as asked["cancel", n]:
                gone = await till.post(f"/pos/orders/{sold.json()['id']}/void", json={"manager_pin": "1234", "note": "uji"})
            assert gone.status_code == 200, gone.text
            with _asked() as asked["hold", n]:
                held = await till.post("/pos/drafts", json={"lines": _lines(ids), "order_type": "dine_in", "table_label": f"M{n}", "client_ref": uuid.uuid4().hex})
            with _asked() as asked["send", n]:
                sent = await till.post(f"/pos/open-orders/{held.json()['id']}/send", json={"rev": held.json()["rev"]})
            assert sent.status_code == 200, sent.text
    counted = {what: (len(asked[what, 1]), len(asked[what, 6])) for what in ("quote", "sale", "cancel", "hold", "send")}
    # A recipe, an option and a plain dish on the long one: a few questions more, whatever its length.
    assert all(many - few <= 3 for few, many in counted.values()), counted
    assert counted["sale"][1] <= 32 and counted["quote"][1] <= 12, counted


async def test_the_screens_that_ask_all_day_cost_the_same_however_busy_it_is(cafe):
    async with _client(cafe) as till:
        asked = {}
        for busy in (0, 1):
            for n in range(2 + 6 * busy):
                held = (await till.post("/pos/drafts", json={"lines": _lines(cafe.menu[:4]), "order_type": "dine_in", "table_label": f"M{busy}{n}",
                                                             "client_ref": uuid.uuid4().hex})).json()
                assert (await till.post(f"/pos/open-orders/{held['id']}/send", json={"rev": held["rev"]})).status_code == 200
                await _pay(till, cafe.menu[n % 3:])
            for path in ("/pos/active-orders", "/pos/kitchen/board", "/pos/print-jobs?scope=open", "/pos/orders"):
                with _asked() as asked[path, busy]:
                    r = await till.get(path)
                assert r.status_code == 200, r.text
    counted = {path: (len(asked[path, 0]), len(q)) for (path, busy), q in asked.items() if busy}
    assert all(few == many for few, many in counted.values()), counted


async def test_what_is_open_is_found_without_reading_every_order(cafe):
    """After the fifth time the database keeps one plan for a question, made without looking at the values
    in it. The index of open orders is of use to that plan only when the question itself says 'open'."""
    async with _client(cafe) as till:
        with _asked() as asked:
            for path in ("/pos/active-orders", "/pos/kitchen/board"):
                assert (await till.get(path)).status_code == 200
    about_open = {q for q in asked if "orders.status = " in q}
    assert about_open
    async with cafe.till() as s:
        ask = (await s.connection()).exec_driver_sql
        await ask("set local enable_seqscan = off")
        await ask("set local plan_cache_mode = force_generic_plan")
        for n, q in enumerate(about_open):
            await ask(f"prepare open_{n} as {q}")
            values = ", ".join(["null"] * max(int(x) for x in re.findall(r"\$(\d+)", q + " $0")))
            plan = "\n".join((await ask(f"explain execute open_{n}" + (f"({values})" if values else ""))).scalars())
            assert "idx_orders_open_tickets" in plan, plan


async def test_the_hints_for_the_database_end_with_the_transaction(cafe):
    """Beside the tenant, `set_tenant` says what a row costs. Neither may stay on a connection others get."""
    asked = text("select current_setting('random_page_cost'), current_setting('jit'), coalesce(current_setting('app.current_business_id', true), '')")
    async with plain_session() as s:
        before = (await s.execute(asked)).one()
    async with db.tenant_session(cafe.bid) as s:
        assert (await s.execute(asked)).one() == ("1.1", "off", str(cafe.bid))
        await db.release(s, cafe.bid)       # a slow moment outside; then the same again
        assert (await s.execute(asked)).one() == ("1.1", "off", str(cafe.bid))
    async with plain_session() as s:
        assert (await s.execute(asked)).one() == before
    assert before[2] == ""


async def test_a_cancellation_and_sales_with_the_same_voucher_and_customer_do_not_block_each_other(cafe):
    """Each takes stock, voucher, customer and journal, in that order."""
    async with cafe.till() as s:
        (await ensure_loyalty_settings(s, cafe.bid)).is_active = True
        customer = Customer(business_id=cafe.bid, name="Rina", phone="6281234567001")
        s.add(customer)
        await create_vouchers(s, cafe.bid, code="HEMAT", kind="amount_off", value=D(1000), max_uses=100)
        await s.commit()

    async with _client(cafe) as till:
        with_all = dict(customer_id=str(customer.id), voucher_code="HEMAT")
        first = [await _pay(till, cafe.menu[:2], **with_all) for _ in range(6)]

        async def cancel(order):
            r = await till.post(f"/pos/orders/{order['id']}/void", json={"manager_pin": "1234", "note": "uji"})
            assert r.status_code == 200, r.text

        await asyncio.gather(*[one for o in first for one in (cancel(o), _pay(till, cafe.menu[1:3], **with_all))])
    async with cafe.till() as s:
        uses, points = (await s.execute(text("select (select uses from vouchers), (select points_balance from customers where id = :c)"), {"c": customer.id})).one()
        moved = (await s.execute(text("select sum(points_delta) from points_movements where customer_id = :c"), {"c": customer.id})).scalar_one()
        numbers = (await s.execute(text("select entry_no from journal_entries order by 1"))).scalars().all()
    assert uses == 6 and points == moved > 0
    assert numbers == list(range(1, len(numbers) + 1))


# ── what is read before the dishes are held ─────────────────────────────────


async def test_a_dish_the_server_does_not_know_is_said_in_words(cafe):
    """The menu was replaced while a page with the old one was open."""
    known, gone = _lines(cafe.menu[:1]), _lines([uuid.uuid4()])
    guest = f"/menu/{create_menu_token(business_id=str(cafe.bid))}"
    async with _client(cafe) as till:
        held = (await till.post("/pos/drafts", json={"lines": known, "order_type": "dine_in", "table_label": "M9", "client_ref": uuid.uuid4().hex})).json()
        said = {}
        for lines in (gone, known + gone):
            order = {"lines": lines, "order_type": "dine_in", "table_label": "M1"}
            for how, path, more, words in (
                ("post", "/pos/quote", {}, "Barang tidak ditemukan"),
                ("post", "/pos/orders", {"client_ref": uuid.uuid4().hex, "payments": [{"method": "cash", "amount": 20000}]}, "Barang tidak ditemukan"),
                ("post", "/pos/drafts", {"client_ref": uuid.uuid4().hex}, "Barang tidak ditemukan"),
                ("put", f"/pos/open-orders/{held['id']}", {"rev": held["rev"]}, "Barang tidak ditemukan"),
                ("post", f"{guest}/quote", {}, "Menu tidak ditemukan"),
                ("post", f"{guest}/orders", {"client_ref": uuid.uuid4().hex, "guest_name": "Ani"}, "Menu tidak ditemukan"),
            ):
                r = await getattr(till, how)(path, json={**order, **more})
                if r.status_code != 404 or not r.json()["detail"].startswith(words):
                    said[path, len(lines)] = (r.status_code, r.text)
    assert not said


async def _sell_while_waiting(c, line, amount, meanwhile):
    """Somebody has the dish in hand when the sale starts, does `meanwhile` and lets go."""
    async with c.till() as other, _client(c) as till:
        await hold_stock(other, [uuid.UUID(line["item_id"])])
        body = {"lines": [line], "order_type": "takeaway", "client_ref": uuid.uuid4().hex, "payments": [{"method": "cash", "amount": amount, "tendered": amount}]}
        sale = asyncio.create_task(till.post("/pos/orders", json=body))
        async with asyncio.timeout(10):
            while not (await other.execute(text("select count(*) from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))"))).scalar_one():
                await asyncio.sleep(0.02)
        await meanwhile(other)
        await other.commit()
        return await sale


async def test_goods_that_came_in_while_the_sale_waited_are_in_its_cost(cafe):
    """500 at 8.000 and 500 at 10.000: each costs 9.000 when the sale gets hold of them."""
    dish = cafe.menu[4]

    async def goods_in(s):
        await add_stock(s, await s.get(Item, dish), D(500), unit_cost=D(10000))

    sold = await _sell_while_waiting(cafe, _lines([dish])[0], 20000, goods_in)
    assert sold.status_code == 201, sold.text
    async with cafe.till() as s:
        cost, stock = (await s.execute(text(
            "select l.unit_cost_at_sale, i.current_stock from order_lines l join items i on i.id = l.item_id where l.order_id = :o"), {"o": sold.json()["id"]})).one()
    assert (cost, stock) == (D(9000), D(999))


@pytest.mark.parametrize("size", ["Standar", "Besar"])
async def test_a_price_changed_while_the_sale_waited_is_not_sold_at_the_old_one(cafe, size):
    """Whatever the size: the cashier sees the new total before the money is taken."""
    dish = cafe.menu[4]
    async with cafe.till() as s:
        s.add(ItemVariant(business_id=cafe.bid, item_id=dish, name="Besar", sell_price=D(26000), cost_price=D(8000)))
        await s.flush()
        chosen = (await s.execute(select(ItemVariant).where(ItemVariant.item_id == dish, ItemVariant.name == size))).scalar_one()
        old = int(chosen.sell_price)
        await s.commit()

    async def new_price(s):
        await update_variant(s, await s.get(ItemVariant, chosen.id), await s.get(Item, dish), sell_price=D(old + 2000))

    line = {**_lines([dish])[0], "variant_id": str(chosen.id)}
    refused = await _sell_while_waiting(cafe, line, old, new_price)
    assert refused.status_code == 422 and "tidak sama dengan total" in refused.json()["detail"], refused.text
    async with _client(cafe) as till:
        body = {"lines": [line], "order_type": "takeaway", "client_ref": uuid.uuid4().hex, "payments": [{"method": "cash", "amount": old + 2000}]}
        sold = await till.post("/pos/orders", json=body)
    assert sold.status_code == 201 and D(sold.json()["total"]) == old + 2000, sold.text


async def test_the_sale_that_brings_a_dish_to_its_minimum_warns(cafe):
    """Two dishes, 500 of each on the shelf: one has a minimum of 499, the other of 100."""
    low, plenty = cafe.menu[4:6]
    async with cafe.till() as s:
        for dish, minimum in ((low, 499), (plenty, 100)):
            (await s.get(Item, dish)).reorder_threshold = D(minimum)
        await s.commit()
    async with _client(cafe) as till:
        await _pay(till, [low, plenty])
    async with cafe.till() as s:
        told = (await s.execute(text("select related_item_id, type, severity from alerts"))).all()
    assert [tuple(a) for a in told] == [(low, "low_stock", "medium")]


# ── an answer that did not change is not sent again ─────────────────────────


@pytest.mark.parametrize("path", ["/pos/active-orders", "/pos/kitchen/board"])
async def test_an_answer_that_did_not_change_is_not_sent_again(cafe, path):
    async with _client(cafe) as till:
        await _pay(till, cafe.menu)
        first = await till.get(path)
        tag = first.headers["etag"]
        page = {"Origin": "http://localhost:3000"}
        same = await till.get(path, headers={"If-None-Match": tag, **page})
        assert (same.status_code, same.content, same.headers["etag"]) == (304, b"", tag)
        assert "content-type" not in same.headers and same.headers["cache-control"] == "no-store"
        await _pay(till, cafe.menu[:1])
        new = await till.get(path, headers={"If-None-Match": tag})
        assert new.status_code == 200 and new.headers["etag"] != tag and len(new.content) > len(first.content)
        # An older page does not ask for it and gets everything, as before.
        assert (await till.get(path)).content


async def test_a_page_may_read_the_mark_and_long_answers_travel_packed(cafe):
    origin = {"Origin": get_settings().frontend_origin}
    async with _client(cafe) as till:
        for _ in range(3):
            await _pay(till, cafe.menu)
        r = await till.get("/pos/active-orders", headers={**origin, "Accept-Encoding": "gzip"})
        plain = await till.get("/pos/active-orders", headers={**origin, "Accept-Encoding": "identity"})
        same = await till.get("/pos/active-orders", headers={**origin, "If-None-Match": r.headers["etag"]})
    assert "ETag" in r.headers["access-control-expose-headers"]
    assert r.headers["content-encoding"] == "gzip" and int(r.headers["content-length"]) * 4 < len(r.content)
    assert "content-encoding" not in plain.headers and plain.json() == r.json()
    assert same.status_code == 304 and same.headers["access-control-allow-origin"] == origin["Origin"]


async def test_the_print_bridge_hears_what_it_always_heard(cafe):
    """It is installed on the café's own tablet and is not replaced with the server."""
    bridge = {"Authorization": "Bearer " + create_token(business_id=str(cafe.bid), scope="printer", extra={"printer": "front"}), "Accept-Encoding": "identity"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        r = await client.post("/print/agent/claim", headers=bridge, json={})
    assert r.status_code in (200, 204, 422), r.text
    assert "etag" not in r.headers and "content-encoding" not in r.headers
