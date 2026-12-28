"""Lists come back in the order they were typed: the receipt on every screen and
on paper, the kitchen's ticket and slip, a reversal, and a recipe.

`created_at` used to be the transaction's clock, the same for every line of one
sale, so a list read back by it came in whatever order the database liked.

Needs the local Postgres (roadmap §2). No skip marker.
"""
import uuid
from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import func, select, update

from app.models import Item, ItemVariant, Order, OrderLine, PoLine, PurchaseOrder, RecipeLine, Supplier
from app.services.catalog import create_modifier, create_modifier_group, ensure_default_variant, recipe_lines_for, set_recipe_line
from app.services.purchasing import lines_of, mark_ordered, update_line
from app.services.receiving import GrLineSpec, receive_goods
from app.services.stock import open_item_stock
from tests.test_prep_routing import _jobs, _owner
from tests.test_service_journey import (  # noqa: F401 (fixtures)
    _auth, _cash, _set_tenant, cafe, client, engine, session_factory,
)

D = Decimal
# Neither alphabetical nor its reverse, with one thing ordered twice.
TYPED = ["Teh", "Bakso", "Soto", "Ayam", "Pisang", "Es", "Teh", "Mie", "Cendol"]


async def _menu(session_factory, c):
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        ids = {}
        for name in sorted(set(TYPED)):
            it = Item(business_id=c["bid"], name=name, unit="pcs", current_stock=D(50), cost_price=D(1000), sell_price=D(5000), prep_station="kitchen")
            s.add(it)
            await s.flush()
            await open_item_stock(s, it, unit_cost=it.cost_price)
            await ensure_default_variant(s, it)
            ids[name] = it.id
        extra = await create_modifier_group(s, await s.get(Item, ids["Teh"]), name="Isi", selection="multi", max_select=4)
        mods = [(await create_modifier(s, extra, name=n)).id for n in ("Susu", "Batu es", "Madu", "Jeruk")]
        await s.commit()
    return ids, mods


async def _sell(client, c, ids, mods):
    lines = [{"item_id": str(ids[n]), "variant_id": None, "modifier_ids": [str(m) for m in mods] if i == 0 else [], "quantity": "1", "notes": None}
             for i, n in enumerate(TYPED)]
    resp = await client.post("/pos/orders", headers=_auth(c["pos"]), json={"lines": lines, "payments": _cash(5000 * len(TYPED))})
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


async def _everywhere(client, session_factory, c, oid):
    """The names of one sale, on each screen and slip that lists them."""
    pos = _auth(c["pos"])
    receipt = (await client.get(f"/pos/orders/{oid}/receipt", headers=pos)).json()
    owner = (await client.get(f"/api/orders/{oid}/receipt", headers=_owner(c))).json()
    board = (await client.get("/pos/kitchen/board", headers=pos)).json()
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        slips = {j.kind: [b["name"] for b in j.document["blocks"] if b["t"].startswith("item")] for j in await _jobs(s, oid)}
    return {
        "receipt": [l["name"] for l in receipt["lines"]],
        "kitchen": [l["item_name"] for t in board["tickets"] if t["order_id"] == oid for l in t["lines"]],
        "paper receipt": slips["receipt"], "paper slip": slips["kitchen_ticket"],
        "dashboard": [l["name"] for l in owner["lines"]],
    }


async def test_a_sale_reads_in_the_order_it_was_rung_up_everywhere(client, session_factory, cafe):
    c = cafe
    ids, mods = await _menu(session_factory, c)
    oid = await _sell(client, c, ids, mods)
    for where, names in (await _everywhere(client, session_factory, c, oid)).items():
        assert names == TYPED, where
    receipt = (await client.get(f"/pos/orders/{oid}/receipt", headers=_auth(c["pos"]))).json()
    assert [m["name"] if isinstance(m, dict) else m for m in receipt["lines"][0]["modifiers"]] == ["Susu", "Batu es", "Madu", "Jeruk"]
    # Taking it back writes its lines in the same order after them.
    void = await client.post(f"/pos/orders/{oid}/void", headers=_auth(c["pos"]), json={"manager_pin": "1234", "note": "salah"})
    assert void.status_code == 200, void.text
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        rows = (await s.execute(select(Item.name, OrderLine.quantity).join(Item, Item.id == OrderLine.item_id)
                                .where(OrderLine.order_id == uuid.UUID(oid)).order_by(OrderLine.created_at))).all()
    assert [n for n, _ in rows] == TYPED * 2 and [q > 0 for _, q in rows] == [True] * len(TYPED) + [False] * len(TYPED)


async def test_sales_stored_before_this_with_one_time_for_all_lines_read_in_order_too(client, session_factory, cafe):
    c = cafe
    ids, mods = await _menu(session_factory, c)
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        when = datetime.now(timezone.utc)
        order = Order(business_id=c["bid"], staff_id=c["sari"], status="completed", total=D(45000), subtotal=D(45000), sold_at=when)
        s.add(order)
        await s.flush()
        s.add_all([OrderLine(business_id=c["bid"], order_id=order.id, item_id=ids[n], quantity=D(1), unit_price=D(5000), line_total=D(5000), created_at=when)
                   for n in TYPED])
        await s.commit()
        oid = str(order.id)
    receipt = (await client.get(f"/pos/orders/{oid}/receipt", headers=_auth(c["pos"]))).json()
    assert [l["name"] for l in receipt["lines"]] == TYPED


async def test_a_recipe_keeps_the_order_its_ingredients_were_entered(client, session_factory, cafe):
    c = cafe
    ids, _ = await _menu(session_factory, c)
    entered = ["Soto", "Ayam", "Teh", "Bakso", "Mie", "Es"]
    names = {v: k for k, v in ids.items()}
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        variant = await s.get(ItemVariant, c["standar"])
        for n in entered:
            await set_recipe_line(s, variant, await s.get(Item, ids[n]), quantity=D(1))
        await s.commit()
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        assert [names[r.component_item_id] for r in await recipe_lines_for(s, c["standar"])] == entered
        # A corrected quantity does not move its ingredient to the end.
        await set_recipe_line(s, await s.get(ItemVariant, c["standar"]), await s.get(Item, ids["Soto"]), quantity=D(9))
        await s.commit()
        await _set_tenant(s, c["bid"])
        assert [names[r.component_item_id] for r in await recipe_lines_for(s, c["standar"])] == entered


async def test_a_recipe_saved_with_one_time_for_all_keeps_its_order_when_it_changes(client, session_factory, cafe):
    """Recipes from before this, from an Excel file or the demo: whichever way an ingredient is changed, none of them moves."""
    c = cafe
    ids, _ = await _menu(session_factory, c)
    entered = ["Soto", "Ayam", "Teh", "Bakso", "Mie", "Es"]
    names = {str(v): k for k, v in ids.items()}
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        when = datetime(2026, 9, 1, tzinfo=timezone.utc)
        lines = [RecipeLine(business_id=c["bid"], variant_id=c["standar"], component_item_id=ids[n], quantity=D(1), created_at=when) for n in entered]
        for line in lines:
            s.add(line)
            await s.flush()
        await s.commit()
        first = str(lines[0].id)

    async def shown():
        resp = await client.get(f"/api/variants/{c['standar']}/recipe", headers=_owner(c))
        assert resp.status_code == 200, resp.text
        return [names[l["component_item_id"]] for l in resp.json()]

    assert await shown() == entered
    for name in ("Soto", "Teh", "Soto"):                                          # typed again with another amount
        resp = await client.post(f"/api/variants/{c['standar']}/recipe", headers=_owner(c), json={"component_item_id": str(ids[name]), "quantity": "9"})
        assert resp.status_code == 201 and await shown() == entered, name
    async with session_factory() as s:                                           # one time for all again, for the other way in
        await _set_tenant(s, c["bid"])
        for line in await recipe_lines_for(s, c["standar"]):
            line.created_at = when
            await s.flush()
        await s.commit()
    assert await shown() == entered
    resp = await client.patch(f"/api/recipe-lines/{first}", headers=_owner(c), json={"quantity": "3"})
    assert resp.status_code == 200 and await shown() == entered


async def test_a_purchase_with_one_time_for_all_keeps_its_order_when_it_changes_or_arrives(session_factory, client, cafe):
    c = cafe
    ids, _ = await _menu(session_factory, c)
    entered = ["Soto", "Ayam", "Teh", "Bakso"]
    names = {v: k for k, v in ids.items()}
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        when = datetime(2026, 9, 1, tzinfo=timezone.utc)
        supplier = Supplier(business_id=c["bid"], name="Pasar")
        s.add(supplier)
        await s.flush()
        po = PurchaseOrder(business_id=c["bid"], supplier_id=supplier.id, number=1)
        s.add(po)
        await s.flush()
        for n in entered:
            s.add(PoLine(business_id=c["bid"], po_id=po.id, item_id=ids[n], quantity=D(10), unit_cost=D(1000), line_total=D(10000), created_at=when))
            await s.flush()

        async def shown():
            return [names[l.item_id] for l in await lines_of(s, po.id)]

        lines = await lines_of(s, po.id)
        assert await shown() == entered
        await update_line(s, po, lines[0], quantity=D(20))
        assert await shown() == entered
        await mark_ordered(s, po)
        for _ in range(20):                                                       # Postgres may put a rewritten row in a freed place: until they lie as entered
            for line in lines:                                                    # one time for all again, in the database itself: the objects still say `when`
                await s.execute(update(PoLine).where(PoLine.id == line.id).values(created_at=when).execution_options(synchronize_session=False))
            if await shown() == entered:
                break
        assert (await s.execute(select(func.count(PoLine.created_at.distinct())).where(PoLine.po_id == po.id))).scalar_one() == 1
        assert await shown() == entered
        await receive_goods(s, business_id=c["bid"], po_id=po.id, lines=[GrLineSpec(item_id=ids["Soto"], quantity=D(5), unit_cost=D(1000), po_line_id=lines[0].id)])
        assert await shown() == entered
        await s.rollback()
