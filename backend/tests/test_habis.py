"""A dish whose ingredients are used up (siap-habis): everybody knows before the money, not after.

Nasi Kuning Haruan takes 130 g of fish. When the fish is gone the till's menu, its cart, the guest's
menu, the send to the kitchen and the payment say the same, as they do for a counted bottle. What the
kitchen had already is always paid: the books stop at nothing and the owner reads what was missing.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import uuid
from decimal import Decimal as D

import pytest
from sqlalchemy import select, text

from app.core.security import create_menu_token, create_token, hash_pin
from app.models import Alert, Business, Item, Order, OrderLine, Staff, StockMovement
from app.services.catalog import create_variant, ensure_default_variant, set_recipe_line
from app.services.pricing import ensure_pricing_settings
from app.services.stock import open_item_stock, set_absolute_stock
from app.services.units import ensure_standard_uoms
from tests.conftest import seed_books
from tests.test_service_journey import _auth, _cash, _ref, _set_tenant, client, engine, session_factory  # noqa: F401 (fixtures)

NASI, KECIL, BESAR, TEH = 28000, 20000, 35000, 12000


@pytest.fixture
async def c(session_factory):  # noqa: F811
    async with session_factory() as s:
        biz = Business(name="Warung Haruan", owner_phone=f"62964{uuid.uuid4().hex[:9]}")
        s.add(biz)
        await s.commit()
        bid = biz.id
    async with session_factory() as s:
        await _set_tenant(s, bid)
        await seed_books(s, bid)
        await ensure_pricing_settings(s, bid)
        unit = await ensure_standard_uoms(s, bid)
        staff = [Staff(business_id=bid, name=n, role=r, pin_hash=hash_pin(p)) for n, r, p in (("Bu Ratna", "owner", "1234"), ("Sari", "staff", "2345"), ("Budi", "staff", "3456"))]
        ikan, beras = (Item(business_id=bid, name=n, unit="kg", current_stock=D(q), cost_price=D(p), uom_id=unit["kg"].id)
                       for n, q, p in (("Ikan Haruan", "6", 100000), ("Beras", "50", 15000)))
        nasi, sop = (Item(business_id=bid, name=n, unit="porsi", current_stock=D(0), cost_price=D(0), sell_price=D(p), uom_id=unit["porsi"].id if "porsi" in unit else None)
                     for n, p in (("Nasi Kuning Haruan", NASI), ("Sop Haruan", KECIL)))
        teh = Item(business_id=bid, name="Teh Botol", unit="botol", current_stock=D(10), cost_price=D(5000), sell_price=D(TEH))
        s.add_all([*staff, ikan, beras, nasi, sop, teh])
        await s.flush()
        for it in (ikan, beras, teh):
            await open_item_stock(s, it, unit_cost=it.cost_price)
        satu, kecil = await ensure_default_variant(s, nasi), await ensure_default_variant(s, sop)
        besar = await create_variant(s, sop, name="Besar", sell_price=D(BESAR), cost_price=D(0))
        await ensure_default_variant(s, teh)
        for size, grams in ((satu, 130), (kecil, 100), (besar, 250)):
            await set_recipe_line(s, size, ikan, quantity=D(grams), uom_id=unit["g"].id)
        await set_recipe_line(s, satu, beras, quantity=D(100), uom_id=unit["g"].id)
        await s.commit()
        c = {"bid": bid, "ikan": ikan.id, "beras": beras.id, "nasi": nasi.id, "sop": sop.id, "teh": teh.id, "kecil": kecil.id, "besar": besar.id,
             "menu": create_menu_token(str(bid)), "pos": create_token(business_id=str(bid), scope="pos", staff_id=str(staff[1].id)),
             "pos2": create_token(business_id=str(bid), scope="pos", staff_id=str(staff[2].id)), "owner": create_token(business_id=str(bid), scope="owner")}
    yield c
    async with session_factory() as s:
        await s.delete(await s.get(Business, bid))
        await s.commit()


# ── small words for what a till, a guest and a delivery do ──────────────────


def L(c, item, qty=1, size=None, uid=None):
    return {"item_id": str(c[item]), "quantity": str(qty), **({"variant_id": str(c[size])} if size else {}), **({"uid": uid} if uid else {})}


async def _stock(factory, c, item, qty):
    async with factory() as s:
        await _set_tenant(s, c["bid"])
        await set_absolute_stock(s, await s.get(Item, c[item]), D(str(qty)), reason="opname")
        await s.commit()


async def _left(factory, c, item):
    """The figure, after making sure that the ledger says the same."""
    async with factory() as s:
        await _set_tenant(s, c["bid"])
        now, ledger = (await s.execute(text(
            "select current_stock, (select coalesce(sum(qty_delta), 0) from stock_movements where item_id = i.id) from items i where id = :i"), {"i": c[item]})).one()
        assert now == ledger
        return now


async def _till(client, c, item):  # noqa: F811
    return next(i for i in (await client.get("/pos/items", headers=_auth(c["pos"]))).json() if i["id"] == str(c[item]))


async def _guest(client, c, item):  # noqa: F811
    return next(i for i in (await client.get(f"/menu/{c['menu']}")).json()["items"] if i["id"] == str(c[item]))


async def _sell(client, c, total, *lines, who="pos", **more):  # noqa: F811
    return await client.post("/pos/orders", headers=_auth(c[who]), json={"lines": list(lines), "payments": [{"method": "qris", "amount": str(total)}], **more})


async def _bill(client, c, *lines, table="1", send=True, who="pos"):  # noqa: F811
    return await client.post("/pos/drafts", headers=_auth(c[who]), json={"lines": list(lines), "order_type": "dine_in", "table_label": table, "send": send, "client_ref": _ref()})


async def _pay(client, c, bill, total=None, who="pos", ref=None):  # noqa: F811
    return await client.post(f"/pos/tickets/{bill['id']}/settle", headers=_auth(c[who]), json={
        "payments": _cash(total if total is not None else bill["total"]), "rev": bill["rev"], "client_ref": ref})


async def _quote(client, c, *lines, bill=None):  # noqa: F811
    r = await client.post("/pos/quote", headers=_auth(c["pos"]), json={"lines": list(lines), "order_type": "dine_in", **({"order_id": bill["id"]} if bill else {})})
    assert r.status_code == 200, r.text
    return r.json()


async def _warnings(factory, c):
    async with factory() as s:
        await _set_tenant(s, c["bid"])
        return (await s.execute(select(Alert).where(Alert.metric == "served_short"))).scalars().all()


async def _balance(factory, c, code):
    async with factory() as s:
        await _set_tenant(s, c["bid"])
        return (await s.execute(text("select coalesce(sum(l.debit - l.credit), 0) from journal_lines l join accounts a on a.id = l.account_id where a.code = :c"), {"c": code})).scalar_one()


# ── 1. The till's menu and the guest's menu ─────────────────────────────────


async def test_the_dish_reads_habis_at_both_menus_when_its_fish_is_gone(client, session_factory, c):  # noqa: F811
    till, guest = await _till(client, c, "nasi"), await _guest(client, c, "nasi")
    assert till["available"] and till["made_to_order"] and till["variants"][0]["servings_left"] == 46 and guest["available"]      # 6 kg / 130 g
    await _stock(session_factory, c, "ikan", "0.13")          # exactly one more plate
    assert (await _till(client, c, "nasi"))["variants"][0]["servings_left"] == 1 and (await _guest(client, c, "nasi"))["available"]
    await _stock(session_factory, c, "ikan", "0.02")
    till, guest = await _till(client, c, "nasi"), await _guest(client, c, "nasi")
    assert till["available"] is False and till["variants"][0]["servings_left"] == 0 and guest["available"] is False
    # Guests read whether, never how much or of what.
    assert not any(k in str(guest) for k in ("servings", "Ikan", "stock", "left"))
    assert (await _till(client, c, "teh"))["available"] and (await _guest(client, c, "teh"))["available"]


async def test_a_size_that_needs_more_is_out_by_itself(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.2")
    for item in (await _till(client, c, "sop"), await _guest(client, c, "sop")):
        assert item["available"] and {v["id"]: v["available"] for v in item["variants"]} == {str(c["kecil"]): True, str(c["besar"]): False}
    r = await client.post(f"/menu/{c['menu']}/orders", json={"lines": [L(c, "sop", size="besar")], "order_type": "takeaway"})
    assert r.status_code == 409 and r.json()["detail"].startswith("Sop Haruan · Besar sedang tidak tersedia")
    assert (await _sell(client, c, BESAR, L(c, "sop", size="besar"))).status_code == 409
    assert (await _sell(client, c, KECIL, L(c, "sop", size="kecil"))).status_code == 201
    assert await _left(session_factory, c, "ikan") == D("0.100")


async def test_what_open_tables_were_sent_is_not_offered_again(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.3")
    assert (await _bill(client, c, L(c, "nasi", 2))).status_code == 201
    assert (await _till(client, c, "nasi"))["available"] is False and (await _guest(client, c, "nasi"))["available"] is False
    assert await _left(session_factory, c, "ikan") == D("0.300")       # nothing is taken before payment
    await _stock(session_factory, c, "teh", 2)
    assert (await _bill(client, c, L(c, "teh", 2), table="2")).status_code == 201
    teh = await _till(client, c, "teh")
    assert teh["available"] is False and D(teh["left"]) == 0 and D(teh["current_stock"]) == 2


async def test_the_last_bottle_on_a_table_is_not_sold_once_more_at_the_counter(client, session_factory, c):  # noqa: F811
    """The day at the till: table 5 had the last croissant, the counter sold it again and table 5 could not pay."""
    await _stock(session_factory, c, "teh", 1)
    table = (await _bill(client, c, L(c, "teh"), table="5")).json()
    assert (await _quote(client, c, L(c, "teh")))["short"] == ["Stok tidak cukup — Teh Botol tersisa 0"]
    assert (await _sell(client, c, TEH, L(c, "teh"), who="pos2")).status_code == 409
    assert (await _pay(client, c, table)).status_code == 200              # its own bottle is no reason to refuse it
    assert await _left(session_factory, c, "teh") == 0 and await _warnings(session_factory, c) == []


async def test_it_is_back_by_itself_when_stock_comes_in(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.02")
    first = await client.get("/pos/items", headers=_auth(c["pos"]))
    same = await client.get("/pos/items", headers={**_auth(c["pos"]), "If-None-Match": first.headers["etag"]})
    assert same.status_code == 304
    await _stock(session_factory, c, "ikan", "2.02")
    moved = await client.get("/pos/items", headers={**_auth(c["pos"]), "If-None-Match": first.headers["etag"]})
    assert moved.status_code == 200 and next(i for i in moved.json() if i["id"] == str(c["nasi"]))["available"]
    assert (await _guest(client, c, "nasi"))["available"] and (await _quote(client, c, L(c, "nasi")))["short"] == []
    assert (await _sell(client, c, NASI, L(c, "nasi"))).status_code == 201


# ── 2. The cart as a whole ──────────────────────────────────────────────────


async def test_the_cart_says_it_before_the_money_and_names_the_dish_and_the_fish(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.02")
    said = "Stok tidak cukup untuk Nasi Kuning Haruan — Ikan Haruan tersisa 0,02 kg"
    quote = await _quote(client, c, L(c, "nasi"), L(c, "teh"))
    assert quote["short"] == [said] and D(quote["total"]) == NASI + TEH
    refused = await _sell(client, c, NASI, L(c, "nasi"))
    assert refused.status_code == 409 and refused.json()["detail"] == said


async def test_two_dishes_of_the_same_fish_are_counted_together(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.2")        # one nasi or one small sop, not both
    assert (await _quote(client, c, L(c, "nasi")))["short"] == [] == (await _quote(client, c, L(c, "sop", size="kecil")))["short"]
    both = [L(c, "nasi"), L(c, "sop", size="kecil")]
    said = "Stok tidak cukup untuk Sop Haruan · Standar — Ikan Haruan tersisa 0,07 kg"
    assert (await _quote(client, c, *both))["short"] == [said]
    assert (await _sell(client, c, NASI + KECIL, *both)).json()["detail"] == said
    # The guest hears the dish, never the ingredient, before anything is sent.
    for path in ("quote", "orders"):
        r = await client.post(f"/menu/{c['menu']}/{path}", json={"lines": both, "order_type": "takeaway"})
        assert r.status_code == 409 and r.json()["detail"].startswith("Sop Haruan · Standar tidak cukup untuk pesanan ini"), r.text
        assert "Ikan" not in r.text and "0,07" not in r.text
    assert await _left(session_factory, c, "ikan") == D("0.200")


async def test_a_guest_who_wants_more_than_there_is_is_told_to_take_fewer(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.3")
    r = await client.post(f"/menu/{c['menu']}/quote", json={"lines": [L(c, "nasi", 3)], "order_type": "takeaway"})
    assert r.status_code == 409 and r.json()["detail"] == "Nasi Kuning Haruan tidak cukup untuk pesanan ini — kurangi jumlahnya atau pilih menu lain ya"
    assert (await client.post(f"/menu/{c['menu']}/orders", json={"lines": [L(c, "nasi", 2)], "order_type": "takeaway"})).status_code == 201


async def test_a_counted_item_names_its_unit_only_where_it_is_weighed(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "teh", 3)
    assert (await _quote(client, c, L(c, "teh", 4)))["short"] == ["Stok tidak cukup — Teh Botol tersisa 3"]
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        (await s.get(Item, c["ikan"])).sell_price = D(120000)
        await s.commit()
    await _stock(session_factory, c, "ikan", "0.5")
    assert (await _sell(client, c, 240000, L(c, "ikan", 2))).json()["detail"] == "Stok tidak cukup — Ikan Haruan tersisa 0,5 kg"


# ── 3. Sending to the kitchen, and the last plate ───────────────────────────


async def test_the_kitchen_is_not_sent_what_cannot_be_made(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.4")
    assert (await _bill(client, c, L(c, "nasi", 2))).status_code == 201
    refused = await _bill(client, c, L(c, "nasi", 2), table="2")
    assert refused.status_code == 409 and refused.json()["detail"] == "Stok tidak cukup untuk Nasi Kuning Haruan — Ikan Haruan tersisa 0,14 kg"
    assert (await _bill(client, c, L(c, "nasi", 1), table="2")).status_code == 201
    # The counter does not sell what a table is waiting for.
    assert (await _sell(client, c, NASI, L(c, "nasi"))).status_code == 409
    # A cancelled plate is free again.
    bills = (await client.get("/pos/active-orders", headers=_auth(c["pos"]))).json()
    line = bills[1]["lines"][0]
    gone = await client.post(f"/pos/open-orders/{bills[1]['id']}/lines/{line['uid']}/cancel", headers=_auth(c["pos"]), json={"rev": bills[1]["rev"], "quantity": "1", "reason": "salah"})
    assert gone.status_code == 200, gone.text
    assert (await _sell(client, c, NASI, L(c, "nasi"))).status_code == 201


async def test_an_order_may_be_put_aside_and_is_checked_when_it_goes(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.2")
    assert (await _bill(client, c, L(c, "nasi"))).status_code == 201
    aside = await _bill(client, c, L(c, "nasi"), table="2", send=False)
    assert aside.status_code == 201
    r = await client.post(f"/pos/open-orders/{aside.json()['id']}/send", headers=_auth(c["pos"]), json={"rev": aside.json()["rev"]})
    assert r.status_code == 409 and "Ikan Haruan tersisa 0,07 kg" in r.json()["detail"]


@pytest.mark.parametrize("first, second", [("sell", "sell"), ("send", "send"), ("send", "sell")])
async def test_the_last_plate_goes_out_once_from_two_tills(client, session_factory, c, first, second):  # noqa: F811
    async def go(what, who, table):
        return await (_sell(client, c, NASI, L(c, "nasi"), who=who) if what == "sell" else _bill(client, c, L(c, "nasi"), table=table, who=who))

    for n in range(4):
        await _stock(session_factory, c, "ikan", "0.15")
        done = await asyncio.gather(go(first, "pos", f"a{n}"), go(second, "pos2", f"b{n}"))
        assert sorted(r.status_code for r in done) == [201, 409], [r.text for r in done]
        won = next(r for r in done if r.status_code == 201).json()
        if won.get("payment") == "unpaid":
            paid = await _pay(client, c, won)
            assert paid.status_code == 200, paid.text
        assert await _left(session_factory, c, "ikan") == D("0.020")
    assert await _warnings(session_factory, c) == []


# ── What the kitchen had is always paid ─────────────────────────────────────


async def _sent_and_then_gone(client, factory, c, line, total, item, now):  # noqa: F811
    bill = await _bill(client, c, line)
    assert bill.status_code == 201, bill.text
    await _stock(factory, c, item, now)      # counted: there was less than the books said
    return bill.json()


async def test_a_sent_dish_is_paid_the_stock_stops_at_nothing_and_the_owner_reads_it(client, session_factory, c):  # noqa: F811
    bill = await _sent_and_then_gone(client, session_factory, c, L(c, "nasi", 2), 2 * NASI, "ikan", "0.05")
    assert (await _quote(client, c, L(c, "nasi", 2, uid=bill["lines"][0]["uid"]), bill=bill))["short"] == []
    paid = await _pay(client, c, bill)
    assert paid.status_code == 200, paid.text
    assert await _left(session_factory, c, "ikan") == 0 and await _left(session_factory, c, "beras") == D("49.800")
    [warning] = await _warnings(session_factory, c)
    assert warning.severity == "high" and not warning.is_acknowledged and warning.type not in ("low_stock", "stockout_risk")
    assert warning.message == "Pesanan 001 sudah dibayar, tapi stoknya tidak cukup: Ikan Haruan kurang 0,21 kg. Stoknya sekarang 0. Hitung ulang, atau catat barang masuk yang belum dicatat."
    row = next(a for a in (await client.get("/api/alerts", headers=_auth(c["owner"]))).json() if a["metric"] == "served_short")
    assert row["related_item_name"] == "Ikan Haruan"


async def test_a_sent_bottle_is_paid_too(client, session_factory, c):  # noqa: F811
    bill = await _sent_and_then_gone(client, session_factory, c, L(c, "teh", 3), 3 * TEH, "teh", 1)
    paid = await _pay(client, c, bill)
    assert paid.status_code == 200, paid.text
    assert await _left(session_factory, c, "teh") == 0
    assert "Teh Botol kurang 2 botol" in (await _warnings(session_factory, c))[0].message


async def test_a_guests_order_that_was_sent_is_paid_too(client, session_factory, c):  # noqa: F811
    placed = await client.post(f"/menu/{c['menu']}/orders", json={"lines": [L(c, "nasi")], "order_type": "dine_in", "table_label": "5"})
    assert placed.status_code == 201, placed.text
    sent = await client.post(f"/pos/open-orders/{placed.json()['id']}/send", headers=_auth(c["pos"]), json={"rev": 0})
    assert sent.status_code == 200, sent.text
    await _stock(session_factory, c, "ikan", 0)
    assert (await _pay(client, c, sent.json())).status_code == 200
    assert len(await _warnings(session_factory, c)) == 1


@pytest.mark.parametrize("item, price, stock", [("nasi", NASI, "ikan"), ("teh", TEH, "teh")])
async def test_what_was_not_sent_yet_is_refused_before_the_money(client, session_factory, c, item, price, stock):  # noqa: F811
    bill = (await _bill(client, c, L(c, item))).json()
    more = await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]), json={"rev": bill["rev"], "lines": [L(c, item)]})
    assert more.status_code == 200, more.text
    bill = more.json()
    assert [bool(l["sent_batch"]) for l in bill["lines"]] == [True, False]
    await _stock(session_factory, c, stock, "0.13" if stock == "ikan" else 1)       # enough for the plate on the table, no more
    asked = [L(c, item, uid=l["uid"]) for l in bill["lines"]]
    assert len((await _quote(client, c, *asked, bill=bill))["short"]) == 1
    refused = await _pay(client, c, bill, 2 * price)
    assert refused.status_code == 409 and "Stok tidak cukup" in refused.json()["detail"]
    # Taken off again, the plate that was served is paid from what is there.
    bill = (await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]), json={"rev": bill["rev"], "lines": []})).json()
    assert (await _pay(client, c, bill, price)).status_code == 200
    assert await _left(session_factory, c, stock) == 0 and await _warnings(session_factory, c) == []


async def _add(client, c, bill, line):  # noqa: F811
    more = await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]), json={"rev": bill["rev"], "lines": [line]})
    assert more.status_code == 200, more.text
    return more.json()


async def _free_sop(client, c):  # noqa: F811
    """With every Nasi Kuning a small Sop for free: 100 g of the same fish."""
    r = await client.post("/api/promos", headers=_auth(c["owner"]), json={
        "name": "Nasi gratis Sop", "kind": "bonus_item", "item_id": str(c["nasi"]), "bonus_item_id": str(c["sop"]), "conditions": [{"kind": "multiples", "quantity": "1"}]})
    assert r.status_code in (200, 201), r.text


async def test_a_guest_does_not_order_the_plate_of_another_table(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.13")
    assert (await _bill(client, c, L(c, "nasi"))).status_code == 201
    asked = {"lines": [L(c, "nasi")], "order_type": "dine_in", "table_label": "5"}
    assert (await client.post(f"/menu/{c['menu']}/orders", json=asked)).status_code == 409
    await _stock(session_factory, c, "ikan", "0.26")
    assert (await client.post(f"/menu/{c['menu']}/orders", json=asked)).status_code == 201


async def test_a_new_line_on_a_bill_leaves_what_other_tables_were_sent(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.30")
    other = (await _bill(client, c, L(c, "nasi"))).json()
    tea = await _add(client, c, (await _bill(client, c, L(c, "teh"), table="2")).json(), L(c, "nasi", 2))
    refused = await _pay(client, c, tea, TEH + 2 * NASI)         # 260 g, and 130 of the 300 are on table 1
    assert refused.status_code == 409 and "Stok tidak cukup" in refused.json()["detail"]
    assert await _left(session_factory, c, "ikan") == D("0.300")
    assert (await _pay(client, c, other)).status_code == 200 and await _warnings(session_factory, c) == []


async def test_a_new_line_leaves_the_plates_of_its_own_table_and_of_the_others(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.30")
    other = (await _bill(client, c, L(c, "nasi"))).json()
    bill = await _add(client, c, (await _bill(client, c, L(c, "nasi"), table="2")).json(), L(c, "nasi"))
    assert (await _pay(client, c, bill, 2 * NASI)).status_code == 409        # three plates are 390 g
    assert await _left(session_factory, c, "ikan") == D("0.300")
    assert (await _pay(client, c, other)).status_code == 200 and await _warnings(session_factory, c) == []


async def test_a_new_line_leaves_the_free_dish_of_its_own_bill(client, session_factory, c):  # noqa: F811
    await _free_sop(client, c)
    bill = (await _bill(client, c, L(c, "nasi"))).json()
    bill = await _add(client, c, bill, L(c, "sop", size="kecil"))
    await _stock(session_factory, c, "ikan", "0.24")                         # the plate and its free Sop are 230 g
    assert (await _pay(client, c, bill, NASI + KECIL)).status_code == 409
    assert await _left(session_factory, c, "ikan") == D("0.240") and await _warnings(session_factory, c) == []


async def test_a_free_dish_that_was_served_short_is_told_too(client, session_factory, c):  # noqa: F811
    await _free_sop(client, c)
    bill = (await _bill(client, c, L(c, "nasi"))).json()
    await _stock(session_factory, c, "ikan", "0.13")
    assert (await _pay(client, c, bill)).status_code == 200
    [warning] = await _warnings(session_factory, c)
    assert "Ikan Haruan kurang 0,1 kg" in warning.message and await _left(session_factory, c, "ikan") == 0


async def test_a_sale_at_the_counter_is_not_sent_food(client, session_factory, c):  # noqa: F811
    await _stock(session_factory, c, "ikan", "0.05")
    assert (await _sell(client, c, NASI, L(c, "nasi"))).status_code == 409
    away = await _bill(client, c, L(c, "teh"), send=False, table="9")
    await _stock(session_factory, c, "teh", 0)
    assert (await _pay(client, c, away.json())).status_code == 409        # put aside, never sent
    assert await _left(session_factory, c, "ikan") == D("0.050") and await _warnings(session_factory, c) == []


@pytest.mark.parametrize("undo", ["void", "refund"])
async def test_undoing_it_puts_back_only_what_was_really_taken(client, session_factory, c, undo):  # noqa: F811
    bill = await _sent_and_then_gone(client, session_factory, c, L(c, "nasi", 2), 2 * NASI, "ikan", "0.05")
    stock_account = await _balance(session_factory, c, "1300")
    assert (await _pay(client, c, bill)).status_code == 200
    r = await client.post(f"/pos/orders/{bill['id']}/{undo}", headers=_auth(c["pos"]), json={"manager_pin": "1234", "note": "salah", "restock": True})
    assert r.status_code == 200, r.text
    assert await _left(session_factory, c, "ikan") == D("0.050") and await _left(session_factory, c, "beras") == 50
    # In the books too the sale is undone to the rupiah.
    assert await _balance(session_factory, c, "1300") == stock_account and await _balance(session_factory, c, "5100") == 0


@pytest.mark.parametrize("item, stock, now, cost", [("nasi", "ikan", "0.05", "14500"), ("teh", "teh", 0, "5000")])
async def test_the_profit_does_not_look_better_for_it(client, session_factory, c, item, stock, now, cost):  # noqa: F811
    """130 g at Rp 100.000 and 100 g at Rp 15.000 is Rp 14.500 a plate, whatever the books still held."""
    price = NASI if item == "nasi" else TEH
    bill = await _sent_and_then_gone(client, session_factory, c, L(c, item), price, stock, now)
    assert (await _pay(client, c, bill)).status_code == 200
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        line = (await s.execute(select(OrderLine).where(OrderLine.order_id == uuid.UUID(bill["id"])))).scalar_one()
        assert line.unit_cost_at_sale == D(cost)
        taken = (await s.execute(select(StockMovement.qty_delta).where(StockMovement.source_id == line.id, StockMovement.item_id == c[stock]))).scalars().all()
        assert taken == ([D("-0.050")] if item == "nasi" else [])
    assert await _balance(session_factory, c, "5100") == D(cost)


@pytest.mark.parametrize("same_moment", [False, True])
async def test_paid_twice_is_taken_and_told_once(client, session_factory, c, same_moment):  # noqa: F811
    bill = await _sent_and_then_gone(client, session_factory, c, L(c, "nasi", 2), 2 * NASI, "ikan", "0.05")
    ref = _ref()
    taps = [_pay(client, c, bill, ref=ref), _pay(client, c, bill, ref=ref)]
    done = await asyncio.gather(*taps) if same_moment else [await t for t in taps]
    assert [r.status_code for r in done] == [200, 200], [r.text for r in done]
    assert await _left(session_factory, c, "ikan") == 0 and await _left(session_factory, c, "beras") == D("49.800")
    assert len(await _warnings(session_factory, c)) == 1


async def test_two_tills_charge_the_same_table_at_the_same_moment(client, session_factory, c):  # noqa: F811
    bill = await _sent_and_then_gone(client, session_factory, c, L(c, "nasi", 2), 2 * NASI, "ikan", "0.05")
    done = await asyncio.gather(_pay(client, c, bill, ref=_ref()), _pay(client, c, bill, who="pos2", ref=_ref()))
    assert sorted(r.status_code for r in done) == [200, 409], [r.text for r in done]
    assert await _left(session_factory, c, "beras") == D("49.800") and len(await _warnings(session_factory, c)) == 1


async def test_two_tables_with_too_little_for_both_are_both_paid(client, session_factory, c):  # noqa: F811
    bills = [(await _bill(client, c, L(c, "nasi"), table=t)).json() for t in "12"]
    await _stock(session_factory, c, "ikan", "0.2")
    done = await asyncio.gather(*(_pay(client, c, b, who=w) for b, w in zip(bills, ("pos", "pos2"))))
    assert [r.status_code for r in done] == [200, 200], [r.text for r in done]
    assert await _left(session_factory, c, "ikan") == 0
    [warning] = await _warnings(session_factory, c)
    assert "Ikan Haruan kurang 0,06 kg" in warning.message


async def test_the_night_keeps_its_own_warnings_and_leaves_this_one(client, session_factory, c):  # noqa: F811
    """A delivery closes the low stock warnings of the fish, not this one; and this one takes no place of the night's five."""
    from app.services.stock import record_movement

    bill = await _sent_and_then_gone(client, session_factory, c, L(c, "nasi"), NASI, "ikan", 0)
    assert (await _pay(client, c, bill)).status_code == 200
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        (await s.get(Item, c["ikan"])).current_stock = D(5)
        await record_movement(s, business_id=c["bid"], item_id=c["ikan"], qty_delta=D(5), reason="purchase")
        await s.commit()
    [warning] = await _warnings(session_factory, c)
    assert not warning.is_acknowledged and not (warning.details or {}).get("closed") and warning.rule_key is None


async def test_an_english_cafe_reads_it_in_english(client, session_factory, c):  # noqa: F811
    async with session_factory() as s:
        (await s.get(Business, c["bid"])).language_preference = "en"
        await s.commit()
    bill = await _sent_and_then_gone(client, session_factory, c, L(c, "nasi"), NASI, "ikan", "0.02")
    assert (await _pay(client, c, bill)).status_code == 200
    assert "Order 001 is paid, but the stock did not cover it: Ikan Haruan short by 0.11 kg." in (await _warnings(session_factory, c))[0].message


async def test_an_open_bill_from_the_old_version_is_paid_as_well(client, session_factory, c):  # noqa: F811
    """The cart as the version before this wrote it: nothing new in it is needed."""
    bill = await _sent_and_then_gone(client, session_factory, c, L(c, "nasi"), NASI, "ikan", 0)
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        cart = (await s.get(Order, uuid.UUID(bill["id"]))).cart
    assert not any(k in line for line in cart["lines"] for k in ("served", "short", "available"))
    assert (await _pay(client, c, bill)).status_code == 200
