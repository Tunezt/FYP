"""Lists come back in the order they were typed: the receipt on every screen and
on paper, the kitchen's ticket and slip, a reversal, and a recipe.

`created_at` used to be the transaction's clock, the same for every line of one
sale, so a list read back by it came in whatever order the database liked.

Needs the local Postgres (roadmap §2). No skip marker.
"""
import uuid
from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import select

from app.models import Item, ItemVariant, Order, OrderLine
from app.services.catalog import create_modifier, create_modifier_group, ensure_default_variant, recipe_lines_for, set_recipe_line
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
