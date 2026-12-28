"""A sale from a paper note with its size and its extras (siap-biaya-2).

A Jumbo or an extra shot sold on paper went into the books at the price of the
standard size, so the paper and the books differed. The slip now carries both,
priced by the calculation the till uses.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D

import pytest
from sqlalchemy import select, text

from app.models import Item, ItemVariant, OrderLine, OrderLineModifier
from app.services.catalog import create_modifier, create_modifier_group

from tests.test_backdated_sales import _auth, _set_tenant, cafe, client, engine, session_factory  # noqa: F401  (fixtures)


@pytest.fixture
async def menu(session_factory, cafe):  # noqa: F811
    """Kopi: Standar 20.000, Jumbo 28.000; extra shot +6.000, one kind of sugar. Teh has neither."""
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        kopi = await s.get(Item, cafe["kopi"])
        jumbo = ItemVariant(business_id=cafe["bid"], item_id=kopi.id, name="Jumbo", sell_price=D(28000), cost_price=D(11000))
        old = ItemVariant(business_id=cafe["bid"], item_id=kopi.id, name="Mini", sell_price=D(12000), cost_price=D(5000), is_active=False)
        teh = Item(business_id=cafe["bid"], name="Teh", unit="cup", current_stock=D(0), cost_price=D(2000), sell_price=D(8000))
        s.add_all([jumbo, old, teh])
        await s.flush()
        extra = await create_modifier_group(s, kopi, name="Tambahan", selection="multi")
        sugar = await create_modifier_group(s, kopi, name="Gula", selection="single", is_required=True, min_select=1)
        shot = await create_modifier(s, extra, name="Extra shot", price_delta=D(6000))
        less, normal = [await create_modifier(s, sugar, name=n, price_delta=D(0)) for n in ("Sedikit", "Normal")]
        await s.execute(text("update pricing_settings set tax_rate = 0.10, tax_inclusive = false"))
        await s.commit()
        return {**cafe, "jumbo": jumbo.id, "mini": old.id, "teh": teh.id, "shot": shot.id, "less": less.id, "normal": normal.id}


def _line(menu, *extras, size=None, item="kopi", qty="1"):
    return {"item_id": str(menu[item]), "quantity": qty, "modifier_ids": [str(menu[e]) for e in extras],
            **({"variant_id": str(menu[size])} if size else {})}


async def _both(client, menu, lines):  # noqa: F811
    """What the form shows before, and what is booked after."""
    when = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    shown = await client.post("/api/backdated-sales/quote", headers=_auth(menu["ownertok"]), json={"sold_at": when, "lines": lines})
    booked = await client.post("/api/backdated-sales", headers=_auth(menu["ownertok"]),
                               json={"sold_at": when, "lines": lines, "staff_id": str(menu["sari"]), "payment_method": "cash"})
    return shown, booked


async def test_a_jumbo_with_an_extra_shot_costs_what_the_till_charges(client, menu, session_factory):  # noqa: F811
    lines = [_line(menu, "shot", "less", size="jumbo", qty="2"), _line(menu, size="variant")]
    shown, booked = await _both(client, menu, lines)
    # 2 x (28.000 + 6.000) + 20.000 = 88.000; tax 10% = 8.800
    assert D(shown.json()["total"]) == D(booked.json()["total"]) == 96800, booked.text
    till = await client.post("/pos/quote", headers=_auth(menu["postok"]), json={"lines": lines, "order_type": "takeaway"})
    assert D(till.json()["total"]) == 96800, till.text
    async with session_factory() as s:
        await _set_tenant(s, menu["bid"])
        rows = (await s.execute(select(OrderLine).where(OrderLine.order_id == uuid.UUID(booked.json()["id"])))).scalars().all()
        assert sorted((r.variant_id, r.unit_price) for r in rows) == sorted([(menu["jumbo"], D(34000)), (menu["variant"], D(20000))])
        names = (await s.execute(select(OrderLineModifier.name))).scalars().all()
        assert sorted(names) == ["Extra shot", "Sedikit"]


async def test_a_price_that_changed_while_the_form_was_open_is_said_first(client, menu, session_factory):  # noqa: F811
    when = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    slip = {"sold_at": when, "lines": [_line(menu, size="jumbo")]}
    shown = (await client.post("/api/backdated-sales/quote", headers=_auth(menu["ownertok"]), json=slip)).json()["total"]
    async with session_factory() as s:
        await _set_tenant(s, menu["bid"])
        (await s.get(ItemVariant, menu["jumbo"])).sell_price = D(30000)
        await s.commit()
    slip |= {"staff_id": str(menu["sari"]), "payment_method": "cash"}
    r = await client.post("/api/backdated-sales", headers=_auth(menu["ownertok"]), json=slip | {"shown_total": shown})
    assert r.status_code == 409 and r.json()["detail"].startswith("Totalnya sekarang Rp 33.000, bukan Rp 30.800 lagi")
    async with session_factory() as s:
        await _set_tenant(s, menu["bid"])
        assert (await s.execute(select(OrderLine.id))).first() is None
    r = await client.post("/api/backdated-sales", headers=_auth(menu["ownertok"]), json=slip | {"shown_total": "33000.00"})
    assert r.status_code == 201 and D(r.json()["total"]) == 33000


async def test_the_form_is_told_what_is_on_the_menu_now(client, menu):  # noqa: F811
    r = await client.get(f"/api/backdated-sales/choices/{menu['kopi']}", headers=_auth(menu["ownertok"]))
    assert r.status_code == 200, r.text
    assert [v["name"] for v in r.json()["variants"]] == ["Standar", "Jumbo"]
    assert {g["name"]: [m["name"] for m in g["modifiers"]] for g in r.json()["modifier_groups"]} == {
        "Tambahan": ["Extra shot"], "Gula": ["Normal", "Sedikit"]}
    r = await client.get(f"/api/backdated-sales/choices/{menu['teh']}", headers=_auth(menu["ownertok"]))
    assert r.json() == {"variants": [], "modifier_groups": []}
    assert (await client.get(f"/api/backdated-sales/choices/{uuid.uuid4()}", headers=_auth(menu["ownertok"]))).status_code == 404


async def test_a_page_from_before_still_books_the_standard_size(client, menu):  # noqa: F811
    shown, booked = await _both(client, menu, [{"item_id": str(menu["kopi"]), "quantity": "1"}])
    assert D(shown.json()["total"]) == D(booked.json()["total"]) == 22000


@pytest.mark.parametrize(("line", "said"), [
    ({"size": "mini"}, "Ukuran Kopi ini sudah tidak ada di menu"),
    ({"item": "teh", "extras": ["shot"]}, "Tambahan Teh ini sudah tidak ada di menu"),
    ({"size": "jumbo", "extras": ["less", "normal"]}, "Pilihan Gula untuk Kopi terlalu banyak"),
])
async def test_what_cannot_be_booked_is_said_with_the_price_already(client, menu, line, said):  # noqa: F811
    extras = line.pop("extras", [])
    shown, booked = await _both(client, menu, [_line(menu, *extras, **line)])
    assert (shown.status_code, booked.status_code) == (409, 409)
    assert said in shown.json()["detail"] and said in booked.json()["detail"]
