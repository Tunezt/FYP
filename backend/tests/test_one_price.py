"""One price, from the guest's phone to the drawer.

A guest saw Rp 27.060 and the till charged Rp 21.648: the menu did not count the
promo. The table below sells one bill at a time through the real routes, on two
roads (a guest's order at a table that is sent and then paid, and a sale rung up
at the counter), and compares every place the money is written: the guest's quote
and status page, the till's quote, the stored order, the payments, the receipt
(screen, public page and paper) and the drawer. Every expected figure was worked
out by hand; the sum is written next to it.

Needs the local Postgres (roadmap §2). No skip marker.
"""
import asyncio
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP

import pytest
from sqlalchemy import func, select, update

from app.core.security import create_menu_token, create_token, hash_pin
from app.models import (
    Business, Customer, Item, LoyaltySettings, Order, OrderLine, Payment, PricingSettings, PrintJob, Promo,
    PromoCondition, Staff, StockMovement, Voucher,
)
from app.services.catalog import create_modifier, create_modifier_group, create_variant, ensure_default_variant
from app.services.points import ensure_loyalty_settings
from app.services.pricing import ensure_pricing_settings
from app.services.promos import create_promo, update_promo
from app.services.stock import open_item_stock
from app.services.vouchers import create_vouchers
from tests.conftest import seed_books
from tests.test_receipt_content import _paper_lines
from tests.test_service_journey import _auth, _set_tenant, client, engine, session_factory  # noqa: F401 (fixtures)

D = Decimal


def whole(x) -> Decimal:
    return D(x).quantize(D(1), rounding=ROUND_HALF_UP)


@pytest.fixture
async def shop(session_factory):
    """Nasi 35.000 (Dapur) · Kopi 20.000 / Large 25.000, a required temperature, Extra shot +5.000 (Bar) ·
    Teh 15.000 (Bar) · Kacang 17.500 per kg (Bar). PB1 10% on top. The cashier's drawer opens with 100.000."""
    async with session_factory() as s:
        biz = Business(name="Satu Harga", owner_phone=f"62971{uuid.uuid4().hex[:9]}")
        biz.created_at = datetime.now(timezone.utc) - timedelta(days=30)
        s.add(biz)
        await s.commit()
        bid = biz.id
    async with session_factory() as s:
        await _set_tenant(s, bid)
        await seed_books(s, bid)
        pricing = await ensure_pricing_settings(s, bid)
        pricing.tax_rate, pricing.tax_inclusive, pricing.tax_label = D("0.10"), False, "PB1"
        loyalty = await ensure_loyalty_settings(s, bid)
        loyalty.is_active, loyalty.rupiah_per_point, loyalty.point_value, loyalty.min_redeem_points = True, D(1000), D(100), 0
        owner = Staff(business_id=bid, name="Bu Ratna", role="owner", pin_hash=hash_pin("1234"))
        sari = Staff(business_id=bid, name="Sari", pin_hash=hash_pin("2345"))
        budi = Staff(business_id=bid, name="Budi", pin_hash=hash_pin("3456"))
        items = {
            "nasi": Item(business_id=bid, name="Nasi", unit="porsi", current_stock=D(500), cost_price=D(12000), sell_price=D(35000), prep_station="kitchen"),
            "kopi": Item(business_id=bid, name="Kopi", unit="cup", current_stock=D(500), cost_price=D(6000), sell_price=D(20000), prep_station="bar"),
            "teh": Item(business_id=bid, name="Teh", unit="cup", current_stock=D(500), cost_price=D(3000), sell_price=D(15000), prep_station="bar"),
            "kacang": Item(business_id=bid, name="Kacang", unit="kg", current_stock=D(500), cost_price=D(9000), sell_price=D(17500), prep_station="bar"),
        }
        ani = Customer(business_id=bid, name="Ani", phone="6281234567890", points_balance=100)
        s.add_all([owner, sari, budi, ani, *items.values()])
        await s.flush()
        for it in items.values():
            await open_item_stock(s, it, unit_cost=it.cost_price)
        for key in ("nasi", "teh", "kacang"):
            await ensure_default_variant(s, items[key])
        standar = await ensure_default_variant(s, items["kopi"])
        large = await create_variant(s, items["kopi"], name="Large", sell_price=D(25000), cost_price=D(7500))
        suhu = await create_modifier_group(s, items["kopi"], name="Suhu", selection="single", is_required=True)
        panas = await create_modifier(s, suhu, name="Panas", is_default=True)
        dingin = await create_modifier(s, suhu, name="Dingin")
        extra = await create_modifier_group(s, items["kopi"], name="Tambahan", selection="multi")
        shot = await create_modifier(s, extra, name="Extra shot", price_delta=D(5000))
        await s.commit()
        c = {
            "bid": bid, "ani": ani.id, "sari": sari.id, "budi": budi.id, "standar": standar.id, "large": large.id,
            "panas": panas.id, "dingin": dingin.id, "shot": shot.id, **{k: v.id for k, v in items.items()},
            "pos": create_token(business_id=str(bid), scope="pos", staff_id=str(sari.id)),
            "pos2": create_token(business_id=str(bid), scope="pos", staff_id=str(budi.id)),
            "owner": create_token(business_id=str(bid), scope="owner"),
            "menu": create_menu_token(str(bid)),
        }
    yield c
    async with session_factory() as s:
        row = await s.get(Business, bid)
        if row:
            await s.delete(row)
        await s.commit()


# ── small tools ─────────────────────────────────────────────────────────────


def L(item, qty=1, *, size=None, mods=(), off=0):
    return {"item": item, "qty": str(qty), "size": size, "mods": mods, "off": off}


def _body(c, line, **extra):
    return {"item_id": str(c[line["item"]]), "variant_id": str(c[line["size"]]) if line["size"] else None,
            "modifier_ids": [str(c[m]) for m in line["mods"]], "quantity": line["qty"], **extra}


def _till(c, line):
    return _body(c, line, line_discount=str(line["off"]))


async def _db(session_factory, c, fn):
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        out = await fn(s)
        await s.commit()
        return out


async def _promo(session_factory, c, **kw):
    if "item" in kw:
        kw["item_id"] = c[kw.pop("item")]
    if "bonus" in kw:
        kw["bonus_item_id"] = c[kw.pop("bonus")]
    return (await _db(session_factory, c, lambda s: create_promo(s, c["bid"], **kw))).id


async def _promo_window(session_factory, c, promo_id, *, starts=None, ends=None):
    """Happy hour starts or ends: the promo gets a window that opens or closes at that moment."""
    async def run(s):
        await update_promo(s, await s.get(Promo, promo_id), conditions=[{"kind": "date_range", "starts_at": starts, "ends_at": ends}])
    await _db(session_factory, c, run)


def ago(**kw):
    return datetime.now(timezone.utc) - timedelta(**kw)


async def _ok(resp, code=200):
    assert resp.status_code == code, resp.text
    return resp.json()


async def _open(client, c, *lines, table="7", send=True, token="pos", pin=None):
    """The cashier opens a table's bill and sends it."""
    return await _ok(await client.post("/pos/drafts", headers=_auth(c[token]), json={
        "lines": [_till(c, l) for l in lines], "order_type": "dine_in", "table_label": table, "send": send, "manager_pin": pin}), 201)


async def _add(client, c, bill, *lines, send=True, pin=None):
    return await _ok(await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]), json={
        "rev": bill["rev"], "lines": [_till(c, l) for l in lines], "send": send, "manager_pin": pin}))


def _as_loaded(bill):
    """What the till quotes for a bill it loaded: every line as the server gave it."""
    return [{"item_id": l["item_id"], "variant_id": l["variant_id"], "modifier_ids": l["modifier_ids"], "quantity": l["quantity"],
             "uid": l["uid"], "line_discount": l.get("line_discount", "0")} for l in bill["lines"]]


async def _quote(client, c, lines, *, bill=None, **extra):
    body = {"lines": lines, "order_type": "dine_in", **extra}
    if bill is not None:
        body["order_id"] = bill["id"]
    return await _ok(await client.post("/pos/quote", headers=_auth(c["pos"]), json=body))


async def _settle(client, c, bill, quote, **extra):
    total = D(quote["total"])
    return await client.post(f"/pos/tickets/{bill['id']}/settle", headers=_auth(c["pos"]), json={
        "payments": [{"method": "cash", "amount": str(total)}] if total else [], "rev": bill["rev"],
        "priced_at": quote.get("priced_at"), **extra})


async def _docs(session_factory, c, order_id, *kinds):
    jobs = await _db(session_factory, c, lambda s: _jobs_of(s, order_id))
    return [j.document for j in jobs if not kinds or j.kind in kinds]


async def _jobs_of(s, order_id):
    return (await s.execute(select(PrintJob).where(PrintJob.order_id == uuid.UUID(str(order_id)))
                            .order_by(PrintJob.created_at, PrintJob.id))).scalars().all()


def _rupiah(text_):
    digits = re.sub(r"[^\d-]", "", text_)
    return D(digits)


def add_up(doc):
    """Add a receipt or a table bill by hand, from the paper alone: the items make the Subtotal,
    and Subtotal with every row under it makes the TOTAL. Returns (items, rows, total)."""
    items = sum((_rupiah(b["amount"]) for b in doc["blocks"] if b["t"] == "item_priced"), D(0))
    rows, total = {}, None
    for b in doc["blocks"]:
        if b["t"] == "total":
            total = _rupiah(b["right"])
            break
        if b["t"] == "kv" and "Rp" in b["right"]:
            rows[b["left"]] = _rupiah(b["right"])
    added = rows.get("Subtotal", total)
    for label, amount in rows.items():
        if label not in ("Subtotal", "Pesanan sebelumnya", "Pesanan ini") and "termasuk" not in label:
            added += amount
    return items, rows, total, added


# ── 1. The table ────────────────────────────────────────────────────────────


@dataclass
class Case:
    name: str
    lines: list
    subtotal: int
    total: int
    discount: int = 0
    promo: int = 0
    voucher: int = 0
    service: int = 0
    tax: int = 0
    rounding: int = 0
    guest_total: int | None = None      # when the till adds a discount or a voucher the guest cannot know about
    promos: list = field(default_factory=list)
    settings: dict = field(default_factory=dict)
    bill_discount: int = 0
    voucher_def: dict | None = None
    points: int = 0                     # rupiah paid with points
    qris: int = 0
    tendered: int = 0
    undo: str = "refund"


CASES = [
    # 35.000 + 2 × (25.000 + 5.000) = 95.000 · PB1 9.500
    Case("size and paid extra", [L("nasi"), L("kopi", 2, size="large", mods=("dingin", "shot"))], 95000, 104500, tax=9500, tendered=110000),
    # 35.000 + 15.000 = 50.000 · promo 10% of the nasi 3.500 · 46.500 · PB1 4.650
    Case("percent promo", [L("nasi"), L("teh")], 50000, 51150, promo=3500, tax=4650, undo="void",
         promos=[dict(name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")]),
    # 5 × 15.000 = 75.000 · 4.000 off for every 2: twice = 8.000 · 67.000 · PB1 6.700
    Case("amount promo per two", [L("teh", 5)], 75000, 73700, promo=8000, tax=6700,
         promos=[dict(name="Teh hemat", kind="amount_off", value=D(4000), item="teh", conditions=[{"kind": "multiples", "quantity": 2}])]),
    # 35.000 · 12,5% = 4.375 · 30.625 · PB1 3.062,5 → 3.063: rupiah has no cents
    Case("half a rupiah", [L("nasi")], 35000, 33688, promo=4375, tax=3063, undo="void",
         promos=[dict(name="Nasi 12,5%", kind="percent_off", value=D("0.125"), item="nasi")]),
    # 0,375 kg × 17.500 = 6.562,5 → 6.563 · 10% = 656,3 → 656 · 5.907 · PB1 590,7 → 591
    Case("a weighed item", [L("kacang", "0.375")], 6563, 6498, promo=656, tax=591,
         promos=[dict(name="Kacang 10%", kind="percent_off", value=D("0.10"), item="kacang")]),
    # buy one get one: 20.000 paid + 20.000 free = 40.000 · promo 20.000 · PB1 2.000
    Case("buy one get one", [L("kopi", size="standar", mods=("panas",))], 40000, 22000, promo=20000, tax=2000,
         promos=[dict(name="Kopi 1+1", kind="bonus_item", item="kopi")]),
    # 3 × 30.000 = 90.000 + one free at 20.000 = 110.000 · promo 20.000 · 90.000 · PB1 9.000
    Case("buy one get one, once per bill", [L("kopi", 3, size="large", mods=("panas", "shot"))], 110000, 99000, promo=20000, tax=9000, undo="void",
         promos=[dict(name="Kopi 1+1", kind="bonus_item", item="kopi", max_per_order=1)]),
    # 2 × 35.000 + 15.000 = 85.000. Till: item discount 5.000 + bill discount 3.000 = 8.000.
    # Promo: 10% of the nasi (70.000 − 5.000) = 6.500, then 5.000 off the bill = 11.500. Left 65.500.
    # Voucher 10% = 6.550, at most 6.000. Left 59.500 · PB1 5.950 = 65.450.
    # The guest, without the till's discounts: 85.000 − 7.000 − 5.000 = 73.000 · PB1 7.300 = 80.300.
    Case("promo, item discount, bill discount, voucher and points", [L("nasi", 2, off=5000), L("teh")], 85000, 65450,
         discount=8000, promo=11500, voucher=6000, tax=5950, guest_total=80300, bill_discount=3000,
         promos=[dict(name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi"),
                 dict(name="Belanja 50rb", kind="amount_off", value=D(5000), conditions=[{"kind": "min_spend", "amount": 50000}])],
         voucher_def=dict(kind="percent_off", value=D("0.10"), max_discount=D(6000)), points=2000, qris=33450, tendered=50000),
    # 15.000 · promo 1.500 · the voucher of 100.000 takes only what is left, 13.500 · nothing to pay
    Case("never below zero", [L("teh")], 15000, 0, promo=1500, voucher=13500, guest_total=14850,
         promos=[dict(name="Teh 10%", kind="percent_off", value=D("0.10"), item="teh")],
         voucher_def=dict(kind="amount_off", value=D(100000)), undo="void"),
    # Prices contain the tax: 35.000 − 3.500 = 31.500. Without tax 31.500 / 1,1 = 28.636,36; tax in it 2.863,64.
    # Service 5% of 28.636,36 = 1.432 and its tax 143 = 1.575. Tax inside 3.006,64. Pays 31.500 + 1.575.
    Case("tax included, taxed service", [L("nasi")], 35000, 33075, promo=3500, service=1575, tax=D("3006.64"),
         promos=[dict(name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")],
         settings=dict(tax_inclusive=True, service_charge_rate=D("0.05"), service_before_tax=True)),
    # 50.000 − 3.500 = 46.500 · service 2.325 · PB1 4.882,5 → 4.883 · 53.708 · to the nearest 100: −8
    Case("tax on top, service, rounded to 100", [L("nasi"), L("teh")], 50000, 53700, promo=3500, service=2325, tax=D("4882.50"), rounding=D("-7.50"),
         promos=[dict(name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")],
         settings=dict(service_charge_rate=D("0.05"), service_before_tax=True, rounding_unit=D(100)), undo="void"),
]


async def _prepare(session_factory, c, case):
    for p in case.promos:
        await _promo(session_factory, c, **dict(p))

    async def rest(s):
        if case.settings:
            await s.execute(update(PricingSettings).where(PricingSettings.business_id == c["bid"]).values(**case.settings))
        if case.voucher_def:
            await create_vouchers(s, c["bid"], code="HEMAT", **case.voucher_def)
    await _db(session_factory, c, rest)


def _payments(case):
    cash = case.total - case.points - case.qris
    out = []
    if case.points:
        out.append({"method": "points", "amount": str(case.points)})
    if case.qris:
        out.append({"method": "qris", "amount": str(case.qris)})
    if cash:
        out.append({"method": "cash", "amount": str(cash), "tendered": str(case.tendered) if case.tendered else None})
    return out, cash


@pytest.mark.parametrize("road", ["table", "counter"])
@pytest.mark.parametrize("case", CASES, ids=[k.name for k in CASES])
async def test_every_place_says_the_same_price(client, session_factory, shop, case, road):
    c, pos = shop, _auth(shop["pos"])
    await _prepare(session_factory, c, case)
    await _ok(await client.post("/pos/shift/open", headers=pos, json={"opening_float": "100000"}), 201)
    guest_total = D(case.guest_total if case.guest_total is not None else case.total)
    extras = {"bill_discount": str(case.bill_discount), "voucher_code": "HEMAT" if case.voucher_def else None}
    payments, cash = _payments(case)
    pay = {**extras, "payments": payments, "customer_id": str(c["ani"]), "manager_pin": "1234"}

    weighed = any(D(l["qty"]) % 1 for l in case.lines)      # only the cashier weighs; a guest orders whole portions
    # The guest's phone, before and after ordering.
    if not weighed:
        quote = await _ok(await client.post(f"/menu/{c['menu']}/quote", json={"lines": [_body(c, l) for l in case.lines], "order_type": "dine_in"}))
        assert D(quote["total"]) == guest_total
    if road == "table" and weighed:
        bill = await _open(client, c, *case.lines)
        assert D(bill["total"]) == case.total
        items, rows, total, added = add_up((await _docs(session_factory, c, bill["id"], "nota"))[0])
        assert total == D(bill["total"]) == added and rows.get("Subtotal", total) == items
        till = await _quote(client, c, _as_loaded(bill), bill=bill, **extras)
        assert D(till["total"]) == case.total
        sold = await _ok(await client.post(f"/pos/tickets/{bill['id']}/settle", headers=pos, json={
            **pay, "rev": bill["rev"], "priced_at": till.get("priced_at")}))
    elif road == "table":
        placed = await _ok(await client.post(f"/menu/{c['menu']}/orders", json={
            "lines": [_body(c, l) for l in case.lines], "order_type": "dine_in", "table_label": "7", "expected_total": quote["total"]}), 201)
        assert D(placed["total"]) == guest_total
        bill = (await _ok(await client.get("/pos/active-orders", headers=pos)))[0]
        assert bill["id"] == placed["id"] and D(bill["total"]) == guest_total
        if any(l["off"] for l in case.lines):
            # The cashier gives the item discount on the guest's lines.
            lines = [{**loaded, "line_discount": str(l["off"])} for loaded, l in zip(_as_loaded(bill), case.lines)]
            bill = await _ok(await client.put(f"/pos/open-orders/{bill['id']}", headers=pos, json={"rev": bill["rev"], "lines": lines}))
        bill = await _ok(await client.post(f"/pos/open-orders/{bill['id']}/send", headers=pos, json={"rev": bill["rev"], "manager_pin": "1234"}))
        nota = (await _docs(session_factory, c, bill["id"], "nota"))[0]
        items, rows, total, added = add_up(nota)
        assert total == D(bill["total"]) == added and rows.get("Subtotal", total) == items
        till = await _quote(client, c, _as_loaded(bill), bill=bill, **extras)
        assert D(till["total"]) == case.total
        sold = await _ok(await client.post(f"/pos/tickets/{bill['id']}/settle", headers=pos, json={
            **pay, "rev": bill["rev"], "priced_at": till.get("priced_at")}))
        watched = await _ok(await client.get(f"/menu/{c['menu']}/orders/{bill['id']}?key={placed['access_key']}"))
        assert D(watched["total"]) == case.total
        gross = sum((whole(D(l["unit_price"]) * D(l["quantity"])) for l in watched["lines"] + watched["bonus"]), D(0))
        added = gross - D(watched["discount_total"]) - D(watched["promo_total"]) - D(watched["voucher_total"]) + D(watched["service_charge"]) \
            + (D(0) if watched["tax_inclusive"] else D(watched["tax_total"])) + D(watched["rounding"])
        assert (gross, added) == (case.subtotal, case.total)
    else:
        till = await _quote(client, c, [_till(c, l) for l in case.lines], **extras)
        assert D(till["total"]) == case.total
        sold = await _ok(await client.post("/pos/orders", headers=pos, json={
            **pay, "lines": [_till(c, l) for l in case.lines], "order_type": "dine_in", "table_label": "7", "priced_at": till.get("priced_at")}), 201)

    # The till's quote, the stored order and the receipt carry the same figures.
    want = dict(subtotal=case.subtotal, discount_total=case.discount, promo_total=case.promo, voucher_total=case.voucher,
                service_charge=case.service, tax_total=case.tax, rounding=case.rounding, total=case.total)
    receipt = await _ok(await client.get(f"/pos/orders/{sold['id']}/receipt", headers=pos))
    order = await _db(session_factory, c, lambda s: s.get(Order, uuid.UUID(sold["id"])))
    for key, amount in want.items():
        assert D(till[key]) == amount, ("till quote", key)
        assert D(getattr(order, key)) == amount, ("database", key)
        assert D(sold[key]) == amount, ("sale", key)
        assert D(receipt[key]) == amount, ("receipt", key)
    assert sum((whole(D(l["unit_price"]) * D(l["quantity"])) for l in receipt["lines"]), D(0)) == case.subtotal
    assert sum((D(p["amount"]) for p in receipt["payments"]), D(0)) == case.total
    choice = await _ok(await client.post(f"/pos/orders/{sold['id']}/receipt-choice", headers=pos, json={"choice": "qr"}))
    public = await _ok(await client.get(f"/public/struk/{choice['receipt_code']}"))
    assert {k: D(public[k]) for k in want} == {k: D(v) for k, v in want.items()}

    # The paper adds up without a calculator of our own making.
    paper = (await _docs(session_factory, c, sold["id"], "receipt"))[0]
    assert max(len(l) for l in _paper_lines(paper)) <= 48
    items, rows, total, added = add_up(paper)
    assert total == case.total == added and rows.get("Subtotal", total) == items == case.subtotal

    # The drawer holds exactly the cash that was due, whatever was handed over.
    shift = await _ok(await client.get("/pos/shift", headers=pos))
    assert D(shift["expected_cash"]) == 100000 + cash

    async def state(s):
        paid = (await s.execute(select(func.coalesce(func.sum(Payment.amount), 0)).where(Payment.order_id == order.id))).scalar_one()
        voucher = (await s.execute(select(Voucher.uses).where(Voucher.code == "HEMAT"))).scalar_one_or_none()
        lines = (await s.execute(select(func.sum(OrderLine.line_total + OrderLine.line_discount)).where(OrderLine.order_id == order.id))).scalar_one()
        return D(paid), voucher, (await s.get(Customer, c["ani"])).points_balance, D(lines)

    earned = (case.total - case.points) // 1000
    assert await _db(session_factory, c, state) == (case.total, 1 if case.voucher_def else None, 100 - case.points // 100 + earned, case.subtotal)

    # And all of it comes back.
    await _ok(await client.post(f"/pos/orders/{sold['id']}/{case.undo}", headers=pos, json={"manager_pin": "1234"}))
    assert await _db(session_factory, c, state) == (0, 0 if case.voucher_def else None, 100, 0)
    assert D((await _ok(await client.get("/pos/shift", headers=pos)))["expected_cash"]) == 100000


# ── 2. The guest sees the promo where they choose ───────────────────────────


async def test_the_guest_sees_the_promo_on_the_menu_in_the_cart_and_on_the_order(client, session_factory, shop):
    c = shop
    await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    await _promo(session_factory, c, name="Teh 1+1", kind="bonus_item", item="teh")
    over = await _promo(session_factory, c, name="Kopi kemarin", kind="percent_off", value=D("0.50"), item="kopi")
    await _promo_window(session_factory, c, over, ends=ago(hours=1))
    menu = {i["name"]: i for i in (await _ok(await client.get(f"/menu/{c['menu']}")))["items"]}
    assert menu["Nasi"]["promos"] == ["Nasi 10%"] and D(menu["Nasi"]["promo_price"]) == 31500
    assert menu["Teh"]["promos"] == ["Teh 1+1"] and menu["Teh"]["promo_price"] is None    # one is free, the price is not lower
    assert menu["Kopi"]["promos"] == [] and menu["Kopi"]["promo_price"] is None

    lines = [_body(c, L("nasi")), _body(c, L("teh"))]
    quote = await _ok(await client.post(f"/menu/{c['menu']}/quote", json={"lines": lines, "order_type": "dine_in"}))
    assert D(quote["promo_total"]) == 18500 and [D(l["promo_discount"]) for l in quote["lines"]] == [3500, 0]
    assert [(b["name"], D(b["quantity"]), D(b["unit_price"]), b["promo_name"]) for b in quote["bonus"]] == [("Teh", 1, 15000, "Teh 1+1")]
    # 35.000 + 15.000 + 15.000 free = 65.000 − 18.500 = 46.500 · PB1 4.650
    assert (D(quote["subtotal"]), D(quote["total"])) == (65000, 51150)
    placed = await _ok(await client.post(f"/menu/{c['menu']}/orders", json={
        "lines": lines, "order_type": "dine_in", "table_label": "3", "expected_total": quote["total"]}), 201)
    assert D(placed["promo_total"]) == 18500 and [b["promo_name"] for b in placed["bonus"]] == ["Teh 1+1"]
    assert D(placed["total"]) == 51150


# ── 3. A discount on one item stays with the item, on every road ────────────


@pytest.mark.parametrize("road", ["send", "extra round", "move table", "two tills", "parked and picked up", "paid from Pesanan aktif", "reprice"])
async def test_an_item_discount_follows_the_item(client, session_factory, shop, road):
    """Nasi 35.000 − 5.000 = 30.000 · PB1 3.000 = 33.000; the second round adds a teh: 45.000 · 4.500 = 49.500."""
    c, pos, want = shop, _auth(shop["pos"]), D(33000)
    # The manager's PIN is asked when the discount goes on the bill, and not again when it is paid.
    # "reprice" is for what is not sent yet: a sent item keeps its price.
    parked = road in ("parked and picked up", "reprice")
    bill = await _open(client, c, L("nasi", off=5000), send=not parked, pin=None if parked else "1234")
    if road == "extra round":
        bill, want = await _add(client, c, bill, L("teh")), D(49500)
    elif road == "move table":
        bill = await _ok(await client.put(f"/pos/open-orders/{bill['id']}", headers=pos, json={"rev": bill["rev"], "lines": [], "table_label": "9"}))
    elif road == "two tills":
        # Another tablet reads it, adds a teh without knowing anything about discounts, and sends.
        seen = await _ok(await client.get(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos2"])))
        bill, want = await _ok(await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos2"]), json={
            "rev": seen["rev"], "lines": [_body(c, L("teh"))], "send": True})), D(49500)
    elif road == "parked and picked up":
        loaded = await _ok(await client.get(f"/pos/open-orders/{bill['id']}", headers=pos))
        bill = await _ok(await client.put(f"/pos/open-orders/{bill['id']}", headers=pos, json={
            "rev": loaded["rev"], "lines": _as_loaded(loaded), "send": True, "manager_pin": "1234"}))
    elif road == "reprice":
        async def dearer(s):
            from app.models import ItemVariant
            await s.execute(update(ItemVariant).where(ItemVariant.item_id == c["nasi"]).values(sell_price=D(36000)))
        await _db(session_factory, c, dearer)
        bill, want = await _ok(await client.post(f"/pos/open-orders/{bill['id']}/reprice", headers=pos, json={"rev": bill["rev"]})), D(34100)
    fresh = next(o for o in await _ok(await client.get("/pos/active-orders", headers=pos)) if o["id"] == bill["id"])   # a reload
    nasi = next(l for l in fresh["lines"] if l["name"] == "Nasi")
    assert D(nasi.get("line_discount", 0)) == 5000 and D(fresh["total"]) == want
    quote = await _quote(client, c, _as_loaded(fresh), bill=fresh)
    assert D(quote["total"]) == want and D(quote["discount_total"]) == 5000
    if road == "reprice":        # paid without being sent first: no manager has seen the discount yet
        refused = await _settle(client, c, fresh, quote)
        assert refused.status_code == 403 and "PIN manajer" in refused.json()["detail"]
    sold = await _ok(await _settle(client, c, fresh, quote, **({"manager_pin": "1234"} if road == "reprice" else {})))
    assert (D(sold["total"]), D(sold["discount_total"])) == (want, 5000)
    line = next(l for l in sold["lines"] if l["item_name"] == "Nasi")
    assert D(line["line_discount"]) == 5000


async def test_cancelling_one_of_a_discounted_item_leaves_its_share(client, session_factory, shop):
    """3 nasi 105.000 with 10.000 off; one is cancelled: 70.000 with 6.667 off = 63.333 · PB1 6.333 = 69.666."""
    c, pos = shop, _auth(shop["pos"])
    bill = await _open(client, c, L("nasi", 3, off=10000), L("teh"), pin="1234")
    nasi, teh = (next(l["uid"] for l in bill["lines"] if l["name"] == n) for n in ("Nasi", "Teh"))
    bill = await _ok(await client.post(f"/pos/open-orders/{bill['id']}/lines/{teh}/cancel", headers=pos, json={"rev": bill["rev"], "reason": "tidak jadi"}))
    bill = await _ok(await client.post(f"/pos/open-orders/{bill['id']}/lines/{nasi}/cancel", headers=pos, json={
        "rev": bill["rev"], "quantity": "1", "reason": "tidak jadi"}))
    assert D(bill["lines"][0].get("line_discount", 0)) == 6667 and D(bill["total"]) == 69666
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D(quote["total"]) == 69666
    assert D((await _ok(await _settle(client, c, bill, quote, manager_pin="1234")))["total"]) == 69666


async def test_a_discount_bigger_than_the_item_is_refused_in_words(client, session_factory, shop):
    c = shop
    refused = await client.post("/pos/drafts", headers=_auth(c["pos"]), json={
        "lines": [_till(c, L("teh", off=20000))], "order_type": "dine_in", "table_label": "7"})
    assert refused.status_code == 422 and "Diskon baris" in refused.json()["detail"]
    # A guest cannot give themself a discount.
    sneaky = await _ok(await client.post(f"/menu/{c['menu']}/quote", json={"lines": [_till(c, L("teh", off=5000))], "order_type": "dine_in"}))
    assert D(sneaky["total"]) == 16500


# ── 4. Happy hour starts or ends while the bill is open ─────────────────────


async def test_the_bill_pays_what_it_said_when_happy_hour_ends(client, session_factory, shop):
    """Round 1 in happy hour: nasi 35.000 − 3.500 = 31.500. Round 2 after it: nasi 35.000 in full. 66.500 · 6.650 = 73.150."""
    c, pos = shop, _auth(shop["pos"])
    promo = await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    bill = await _open(client, c, L("nasi"))
    assert D(bill["total"]) == 34650
    await _promo_window(session_factory, c, promo, ends=ago(seconds=1))
    again = await _ok(await client.get(f"/pos/open-orders/{bill['id']}", headers=pos))
    quote = await _quote(client, c, _as_loaded(again), bill=again)
    assert D(again["total"]) == D(quote["total"]) == 34650
    # The till shows a new line at the full price next to the held one, before it is saved.
    mixed = await _quote(client, c, _as_loaded(again) + [_till(c, L("nasi"))], bill=again)
    assert D(mixed["total"]) == 73150
    bill = await _add(client, c, again, L("nasi"))
    assert D(bill["total"]) == 73150
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 73150


async def test_a_promo_that_starts_later_counts_for_what_is_ordered_later(client, session_factory, shop):
    c = shop
    bill = await _open(client, c, L("nasi"))
    await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D(quote["total"]) == D(bill["total"]) == 38500
    bill = await _add(client, c, bill, L("nasi"))
    assert D(bill["total"]) == 73150                 # 35.000 + 31.500 = 66.500 · PB1 6.650
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D((await _ok(await _settle(client, c, bill, quote)))["promo_total"]) == 3500


async def test_the_owner_changing_or_stopping_a_promo_does_not_touch_an_open_bill(client, session_factory, shop):
    c, pos = shop, _auth(shop["pos"])
    promo = await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    bill = await _open(client, c, L("nasi"))

    async def change(s, **kw):
        await update_promo(s, await s.get(Promo, promo), **kw)
    await _db(session_factory, c, lambda s: change(s, value=D("0.50")))
    bill = await _add(client, c, bill, L("nasi"))
    assert D(bill["total"]) == 53900                 # 31.500 at the old 10% + 17.500 at the new 50% = 49.000 · PB1 4.900
    await _db(session_factory, c, lambda s: change(s, is_active=False))
    bill = await _ok(await client.get(f"/pos/open-orders/{bill['id']}", headers=pos))
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    sold = await _ok(await _settle(client, c, bill, quote))
    assert (D(sold["promo_total"]), D(sold["total"])) == (21000, 53900)


async def test_happy_hour_ending_between_the_total_and_the_money(client, session_factory, shop):
    """The customer paid what the screen said; a minute later the promo was over."""
    c, pos = shop, _auth(shop["pos"])
    promo = await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    quote = await _quote(client, c, [_till(c, L("nasi"))])
    await asyncio.sleep(0.05)
    await _promo_window(session_factory, c, promo, ends=datetime.now(timezone.utc))
    body = {"lines": [_till(c, L("nasi"))], "payments": [{"method": "cash", "amount": quote["total"]}], "order_type": "dine_in"}
    late = await client.post("/pos/orders", headers=pos, json=body)
    assert late.status_code == 422                    # an old page: refused, and it asks for a new total
    stale = await client.post("/pos/orders", headers=pos, json={**body, "priced_at": ago(hours=1).isoformat()})
    assert stale.status_code == 422                   # an hour-old total is not a total
    assert D((await _ok(await client.post("/pos/orders", headers=pos, json={**body, "priced_at": quote.get("priced_at")}), 201))["total"]) == 34650


async def test_a_tablet_with_the_old_page_can_still_take_the_money(client, session_factory, shop):
    """The old page quotes a table without saying which bill it is: today's promos, no item discount. It is paid
    what it showed; what the bill itself says is taken as well."""
    c, pos = shop, _auth(shop["pos"])
    promo = await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    first, second = await _open(client, c, L("nasi"), table="1"), await _open(client, c, L("nasi"), table="2")
    await _promo_window(session_factory, c, promo, ends=ago(seconds=1))
    old = await _quote(client, c, [_body(c, L("nasi"))])
    assert D(old["total"]) == 38500
    for bill, amount in ((first, "38500"), (second, "34650")):
        paid = await _ok(await client.post(f"/pos/tickets/{bill['id']}/settle", headers=pos, json={
            "payments": [{"method": "cash", "amount": amount}], "rev": bill["rev"]}))
        assert D(paid["total"]) == D(amount)
    third = await _open(client, c, L("teh"), table="3")
    wrong = await client.post(f"/pos/tickets/{third['id']}/settle", headers=pos, json={"payments": [{"method": "cash", "amount": "1000"}], "rev": third["rev"]})
    assert wrong.status_code == 422 and "Rp 16.500" in wrong.json()["detail"]


async def test_an_open_bill_from_before_this_version_is_still_paid(client, session_factory, shop):
    """Bills opened by the old server carry no promo stamp: they get the promos of the moment they are paid, as before."""
    c = shop
    bill = await _open(client, c, L("nasi"))

    async def strip(s):
        order = await s.get(Order, uuid.UUID(bill["id"]))
        keep = ("promos", "line_discount", "promo_discount")
        cart = {k: v for k, v in order.cart.items() if k not in ("promo_rules", "bonus", "free")}
        order.cart = {**cart, "lines": [{k: v for k, v in l.items() if k not in keep} for l in cart["lines"]]}
    await _db(session_factory, c, strip)
    await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D(quote["total"]) == 34650
    assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 34650


# ── 5. Vouchers, tax settings and receipts ──────────────────────────────────


async def test_two_tills_and_one_last_voucher(client, session_factory, shop):
    c = shop
    await _db(session_factory, c, lambda s: create_vouchers(s, c["bid"], code="SATU", kind="amount_off", value=D(5000), max_uses=1))
    lines = [_till(c, L("teh"))]
    body = {"lines": lines, "voucher_code": "SATU", "payments": [{"method": "cash", "amount": "11000"}]}      # 10.000 · PB1 1.000
    a, b = await asyncio.gather(*(client.post("/pos/orders", headers=_auth(c[t]), json=body) for t in ("pos", "pos2")))
    assert sorted((a.status_code, b.status_code)) == [201, 409]
    lost = a if a.status_code == 409 else b
    assert "oucher" in lost.json()["detail"]
    count = await _db(session_factory, c, lambda s: _count_orders(s))
    assert count == 1                                 # the refused sale left nothing behind


async def _count_orders(s):
    return (await s.execute(select(func.count(Order.id)))).scalar_one()


async def test_a_voucher_after_the_table_bill_is_named_on_the_till(client, session_factory, shop):
    c, pos = shop, _auth(shop["pos"])
    await _db(session_factory, c, lambda s: create_vouchers(s, c["bid"], code="HEMAT", kind="amount_off", value=D(5000)))
    bill = await _open(client, c, L("nasi"))
    assert D(bill.get("nota_total") or 0) == 38500             # what the paper on the table says
    quote = await _quote(client, c, _as_loaded(bill), bill=bill, voucher_code="HEMAT", bill_discount="1000")
    # 35.000 − 1.000 − 5.000 = 29.000 · PB1 2.900
    assert (D(quote["discount_total"]), D(quote["voucher_total"]), D(quote["total"])) == (1000, 5000, 31900)
    sold = await _ok(await _settle(client, c, bill, quote, voucher_code="HEMAT", bill_discount="1000", manager_pin="1234"))
    assert D(sold["total"]) == 31900


async def test_an_old_receipt_keeps_its_own_tax_words(client, session_factory, shop):
    """The owner moves from 10% on top to 11% included; yesterday's receipt still says what was charged."""
    c, pos = shop, _auth(shop["pos"])
    sold = await _ok(await client.post("/pos/orders", headers=pos, json={"lines": [_till(c, L("nasi"))], "payments": [{"method": "cash", "amount": "38500"}]}), 201)
    placed = await _ok(await client.post(f"/menu/{c['menu']}/orders", json={"lines": [_body(c, L("nasi"))], "order_type": "takeaway"}), 201)
    await _ok(await client.post(f"/pos/tickets/{placed['id']}/settle", headers=pos, json={"payments": [{"method": "cash", "amount": "38500"}]}))

    async def new_tax(s):
        await s.execute(update(PricingSettings).where(PricingSettings.business_id == c["bid"]).values(tax_rate=D("0.11"), tax_inclusive=True))
    await _db(session_factory, c, new_tax)
    receipt = await _ok(await client.get(f"/pos/orders/{sold['id']}/receipt", headers=pos))
    watched = await _ok(await client.get(f"/menu/{c['menu']}/orders/{placed['id']}?key={placed['access_key']}"))
    for view in (receipt, watched):
        assert (view["tax_inclusive"], D(view["tax_rate"]), D(view["tax_total"])) == (False, D("0.10"), 3500)


async def test_one_item_sold_through_the_old_route_pays_its_tax(client, session_factory, shop):
    c = shop
    sold = await _ok(await client.post("/pos/sales", headers=_auth(c["pos"]), json={"item_id": str(c["teh"]), "quantity": "2"}))
    order = await _db(session_factory, c, lambda s: _last_order(s))
    assert D(order.total) == 33000 and D(sold["total_price"]) == 30000


async def _last_order(s):
    return (await s.execute(select(Order).order_by(Order.created_at.desc()).limit(1))).scalar_one()


# ── 6. Catat nota: a sale written on paper ──────────────────────────────────


async def _paper_sale(client, c, *lines, at, route="/api/backdated-sales"):
    return await client.post(route, headers=_auth(c["owner"]), json={
        "sold_at": at.isoformat(), "staff_id": str(c["sari"]), "payment_method": "cash",
        "lines": [{"item_id": str(c[l["item"]]), "quantity": l["qty"]} for l in lines]})


async def test_a_paper_sale_counts_the_promo_of_its_own_moment(client, session_factory, shop):
    c = shop
    promo = await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    async def was_there(s):
        await s.execute(update(Promo).where(Promo.id == promo).values(created_at=ago(days=10)))
    await _db(session_factory, c, was_there)
    await _promo_window(session_factory, c, promo, starts=ago(days=3), ends=ago(days=1))
    # Inside the promo's days: 35.000 − 3.500 = 31.500 · PB1 3.150. Before and after it: 38.500.
    for days, want in ((2, 34650), (4, 38500), (0, 38500)):
        at = ago(days=days, minutes=5)
        shown = await _ok(await _paper_sale(client, c, L("nasi"), at=at, route="/api/backdated-sales/quote"))
        assert D(shown["total"]) == want
        assert D((await _ok(await _paper_sale(client, c, L("nasi"), at=at), 201))["total"]) == want


async def test_a_paper_sale_knows_which_promos_existed_then(client, session_factory, shop):
    c = shop
    promo = await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    # Made today: it was not there two days ago.
    assert D((await _ok(await _paper_sale(client, c, L("nasi"), at=ago(days=2)), 201))["total"]) == 38500
    # It ran last week and was switched off just now: the slip from then keeps it.
    async def stop(s):
        await s.execute(update(Promo).where(Promo.id == promo).values(created_at=ago(days=10)))
        await update_promo(s, await s.get(Promo, promo), is_active=False)
    await _db(session_factory, c, stop)
    assert D((await _ok(await _paper_sale(client, c, L("nasi"), at=ago(days=2)), 201))["total"]) == 34650


async def test_a_paper_sale_of_an_item_with_a_required_choice(client, session_factory, shop):
    """The slip says "Kopi", not hot or iced. It is recorded, with a free one when the promo gave it."""
    c = shop
    promo = await _promo(session_factory, c, name="Kopi 1+1", kind="bonus_item", item="kopi")
    async def was_there(s):
        await s.execute(update(Promo).where(Promo.id == promo).values(created_at=ago(days=10)))
    await _db(session_factory, c, was_there)
    row = await _ok(await _paper_sale(client, c, L("kopi", 2), at=ago(days=1)), 201)
    assert D(row["total"]) == 44000 and row["item_count"] == 4


# ── 7. Paper: the table bill, the free item and the receipt ─────────────────


def _slip_items(doc):
    return [(b["qty"], b["name"], b["notes"]) for b in doc["blocks"] if b["t"] == "item"]


async def _take_all(client, session_factory, c):
    """Both printers take what waits for them, as the bridge does: from here on it is on paper."""
    async def run(s):
        await s.execute(update(PrintJob).where(PrintJob.status == "pending").values(status="printed"))
    await _db(session_factory, c, run)


FREE = ("1", "Kopi", "promo: Kopi 1+1")


async def test_the_free_item_goes_to_the_bar_once_with_the_send_that_earns_it(client, session_factory, shop):
    c, pos = shop, _auth(shop["pos"])
    promo = await _promo(session_factory, c, name="Kopi 1+1", kind="bonus_item", item="kopi")
    kopi = L("kopi", size="standar", mods=("panas",))
    # Ordered from the table's QR, accepted by the cashier.
    placed = await _ok(await client.post(f"/menu/{c['menu']}/orders", json={"lines": [_body(c, kopi)], "order_type": "dine_in", "table_label": "7"}), 201)
    assert await _docs(session_factory, c, placed["id"]) == []
    bill = await _ok(await client.post(f"/pos/open-orders/{placed['id']}/send", headers=pos, json={"rev": 0}))
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_ticket"))[0]) == [("1", "Kopi", None), FREE]
    # The nota lists it and takes its price off again: 40.000 − 20.000 · PB1 2.000.
    nota = (await _docs(session_factory, c, bill["id"], "nota"))[0]
    items, rows, total, added = add_up(nota)
    assert (items, rows["Subtotal"], rows["Promo"], total, added) == (40000, 40000, -20000, 22000, 22000)
    # A second round earns another one; a round without coffee earns nothing.
    bill = await _add(client, c, bill, kopi)
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_ticket"))[1]) == [("1", "Kopi", None), FREE]
    bill = await _add(client, c, bill, L("nasi"))
    assert len(await _docs(session_factory, c, bill["id"], "bar_ticket")) == 2
    # The promo ends before they pay: what was made stays free, and nothing prints again.
    await _promo_window(session_factory, c, promo, ends=ago(seconds=1))
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    sold = await _ok(await _settle(client, c, bill, quote))
    assert (D(sold["promo_total"]), D(sold["total"])) == (40000, 82500)       # 40.000 + 35.000 = 75.000 · PB1 7.500
    kinds = [j.kind for j in await _db(session_factory, c, lambda s: _jobs_of(s, bill["id"]))]
    assert sorted(kinds) == ["bar_ticket", "bar_ticket", "kitchen_ticket", "nota", "nota", "nota", "receipt"]


async def test_buy_two_get_one_when_the_two_come_in_different_rounds(client, session_factory, shop):
    c, pos = shop, _auth(shop["pos"])
    await _promo(session_factory, c, name="Teh 2+1", kind="bonus_item", item="teh", conditions=[{"kind": "multiples", "quantity": 2}])
    bill = await _open(client, c, L("teh"))
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_ticket"))[0]) == [("1", "Teh", None)]
    bill = await _add(client, c, bill, L("teh"))
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_ticket"))[1]) == [("1", "Teh", None), ("1", "Teh", "promo: Teh 2+1")]
    # One of the two paid ones is cancelled after the slips printed: the bar is told about the free one too.
    await _take_all(client, session_factory, c)
    uid = bill["lines"][0]["uid"]
    bill = await _ok(await client.post(f"/pos/open-orders/{bill['id']}/lines/{uid}/cancel", headers=pos, json={"rev": bill["rev"], "reason": "tidak jadi"}))
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_cancel"))[0]) == [("1", "Teh", None), ("1", "Teh", "promo: Teh 2+1")]
    assert D(bill["total"]) == 16500
    # Another teh earns it again, and it prints again.
    bill = await _add(client, c, bill, L("teh"))
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_ticket"))[2]) == [("1", "Teh", None), ("1", "Teh", "promo: Teh 2+1")]
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 33000


async def test_the_free_item_is_cancelled_with_the_bill_and_after_payment(client, session_factory, shop):
    c, pos = shop, _auth(shop["pos"])
    await _promo(session_factory, c, name="Beli nasi gratis teh", kind="bonus_item", item="nasi", bonus="teh")
    free = ("1", "Teh", "promo: Beli nasi gratis teh")
    # The free tea is made at the bar, the nasi in the kitchen: each station hears its own part.
    bill = await _open(client, c, L("nasi"), table="1")
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_ticket"))[0]) == [free]
    await _take_all(client, session_factory, c)
    await _ok(await client.post(f"/pos/tickets/{bill['id']}/cancel", headers=pos, json={"reason": "tamu pergi"}))
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_cancel"))[0]) == [free]
    assert _slip_items((await _docs(session_factory, c, bill["id"], "kitchen_cancel"))[0]) == [("1", "Nasi", None)]
    paid = await _open(client, c, L("nasi"), table="2")
    quote = await _quote(client, c, _as_loaded(paid), bill=paid)
    await _ok(await _settle(client, c, paid, quote))
    await _take_all(client, session_factory, c)
    await _ok(await client.post(f"/pos/orders/{paid['id']}/void", headers=pos, json={"manager_pin": "1234"}))
    assert _slip_items((await _docs(session_factory, c, paid["id"], "bar_cancel"))[0]) == [free]


async def test_a_reprinted_slip_still_names_the_free_item(client, session_factory, shop):
    c, pos = shop, _auth(shop["pos"])
    await _promo(session_factory, c, name="Kopi 1+1", kind="bonus_item", item="kopi")
    bill = await _open(client, c, L("kopi", size="standar", mods=("panas",)))
    job = next(j for j in await _db(session_factory, c, lambda s: _jobs_of(s, bill["id"])) if j.kind == "bar_ticket")
    await _ok(await client.post(f"/pos/print-jobs/{job.id}/reprint", headers=pos), 201)
    copies = await _docs(session_factory, c, bill["id"], "bar_ticket")
    assert len(copies) == 2 and _slip_items(copies[0]) == _slip_items(copies[1]) == [("1", "Kopi", None), FREE]


# ── 8. "Minimal belanja" counts the whole bill ──────────────────────────────


NASI_50 = dict(name="Nasi 10% min 50rb", kind="percent_off", value=D("0.10"), item="nasi", conditions=[{"kind": "min_spend", "amount": 50000}])
TEH_50 = dict(name="Nasi dapat teh min 50rb", kind="bonus_item", item="nasi", bonus="teh", conditions=[{"kind": "min_spend", "amount": 50000}])
KOPI = L("kopi", size="standar", mods=("panas",))


async def _cancel(client, c, bill, name, qty=None):
    """Take a sent item off the bill; the first line of that name."""
    uid = next(l["uid"] for l in bill["lines"] if l["name"] == name and l["sent_batch"])
    return await _ok(await client.post(f"/pos/open-orders/{bill['id']}/lines/{uid}/cancel", headers=_auth(c["pos"]), json={
        "rev": bill["rev"], "quantity": qty, "reason": "tidak jadi"}))


async def test_a_second_round_earns_the_promo_of_a_dish_from_the_first(client, session_factory, shop):
    """Nasi 35.000 in happy hour, alone under the 50.000. After happy hour 2 teh: 65.000 on the bill, so the nasi, ordered
    in time, gets its 10%: 65.000 − 3.500 = 61.500 · PB1 6.150 = 67.650. The teh cancelled: 35.000 · 3.500 = 38.500."""
    c = shop
    promo = await _promo(session_factory, c, **NASI_50)
    bill = await _open(client, c, L("nasi"))
    assert D(bill["total"]) == 38500
    assert [(p["name"], D(p["min_spend"])) for p in bill["promos_short"]] == [("Nasi 10% min 50rb", 50000)] and bill["nota_promos"] == []
    async def over(s):
        await update_promo(s, await s.get(Promo, promo), conditions=[
            {"kind": "min_spend", "amount": 50000}, {"kind": "date_range", "starts_at": None, "ends_at": ago(seconds=1)}])
    await _db(session_factory, c, over)
    bill = await _add(client, c, bill, L("teh", 2))
    assert D(bill["total"]) == 67650 and bill["promos_short"] == [] and bill["nota_promos"] == ["Nasi 10% min 50rb"]
    # The second table bill explains itself: what came before, this round, what came off.
    nota = (await _docs(session_factory, c, bill["id"], "nota"))[1]
    items, rows, total, added = add_up(nota)
    assert (items, rows["Pesanan sebelumnya"], rows["Pesanan ini"], rows["Subtotal"], rows["Promo"], total, added) == \
        (30000, 35000, 30000, 65000, -3500, 67650, 67650)
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D(quote["total"]) == 67650
    # A nasi ordered now, after happy hour, pays in full: 100.000 − 3.500 = 96.500 · 9.650.
    late = await _quote(client, c, _as_loaded(bill) + [_till(c, L("nasi"))], bill=bill)
    assert D(late["total"]) == 106150
    # Cancelled below the minimum: the promo goes, and the till can say why.
    bill = await _cancel(client, c, bill, "Teh")
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    for view in (bill, quote):
        assert D(view["total"]) == 38500 and [p["name"] for p in view["promos_short"]] == ["Nasi 10% min 50rb"]
    assert bill["nota_promos"] == ["Nasi 10% min 50rb"]         # it was on the paper the guest holds
    assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 38500


async def test_a_free_item_from_a_minimum_comes_and_goes_with_the_bill(client, session_factory, shop):
    """The second round takes the bill over 50.000: the free teh goes out with it. Cancelled under it: the bar is told."""
    c = shop
    await _promo(session_factory, c, **TEH_50)
    bill = await _open(client, c, L("nasi"))
    assert bill["bonus"] == [] and await _docs(session_factory, c, bill["id"], "bar_ticket") == []
    bill = await _add(client, c, bill, KOPI)                       # 55.000 · PB1 5.500
    free = ("1", "Teh", "promo: Nasi dapat teh min 50rb")
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_ticket"))[0]) == [("1", "Kopi", None), free]
    assert D(bill["total"]) == 60500
    await _take_all(client, session_factory, c)
    bill = await _cancel(client, c, bill, "Kopi")
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_cancel"))[0]) == [("1", "Kopi", None), free]
    assert D(bill["total"]) == 38500 and bill["bonus"] == []
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    sold = await _ok(await _settle(client, c, bill, quote))
    assert D(sold["total"]) == 38500 and [l["item_name"] for l in sold["lines"]] == ["Nasi"]


async def test_a_paper_sale_counts_the_minimum_over_the_whole_slip(client, session_factory, shop):
    c = shop
    promo = await _promo(session_factory, c, **NASI_50)
    async def was_there(s):
        await s.execute(update(Promo).where(Promo.id == promo).values(created_at=ago(days=10)))
    await _db(session_factory, c, was_there)
    for lines, want in (((L("nasi"), L("teh", 2)), 67650), ((L("nasi"),), 38500)):
        assert D((await _ok(await _paper_sale(client, c, *lines, at=ago(days=1), route="/api/backdated-sales/quote")))["total"]) == want
        assert D((await _ok(await _paper_sale(client, c, *lines, at=ago(days=1)), 201))["total"]) == want


# ── 9. A free item that went out stays free ─────────────────────────────────


async def _stock(session_factory, c, item):
    return D((await _db(session_factory, c, lambda s: s.get(Item, c[item]))).current_stock)


async def _set_stock(session_factory, c, item, n):
    async def run(s):
        await s.execute(update(Item).where(Item.id == c[item]).values(current_stock=D(n)))
    await _db(session_factory, c, run)


async def _ledger(session_factory, c, item):
    """What the stock ledger says left with sales (and came back)."""
    async def run(s):
        return D((await s.execute(select(func.coalesce(func.sum(StockMovement.qty_delta), 0)).where(
            StockMovement.item_id == c[item], StockMovement.reason == "sale"))).scalar_one())
    return await _db(session_factory, c, run)


async def test_a_discount_after_the_free_item_was_made_does_not_take_it_back(client, session_factory, shop):
    """2 nasi 70.000, each with a free teh from 50.000. The teh are made; then 25.000 comes off the bill: 45.000 left,
    under the minimum. Subtotal 100.000 − 25.000 − 30.000 (2 teh) = 45.000 · PB1 4.500 = 49.500."""
    c, pos = shop, _auth(shop["pos"])
    await _promo(session_factory, c, **TEH_50)
    bill = await _open(client, c, L("nasi", 2))
    await _take_all(client, session_factory, c)
    quote = await _quote(client, c, _as_loaded(bill), bill=bill, bill_discount="25000")
    assert [(l["promo_name"], D(l["quantity"])) for l in quote["lines"] if l["is_bonus"]] == [("Nasi dapat teh min 50rb", 2)]
    sold = await _ok(await _settle(client, c, bill, quote, bill_discount="25000", manager_pin="1234"))
    assert (D(sold["subtotal"]), D(sold["discount_total"]), D(sold["promo_total"]), D(sold["total"])) == (100000, 25000, 30000, 49500)
    paper = (await _docs(session_factory, c, bill["id"], "receipt"))[0]
    assert ("2", "Teh") in [(b["qty"], b["name"]) for b in paper["blocks"] if b["t"] == "item_priced"]
    assert await _stock(session_factory, c, "teh") == 498
    assert await _docs(session_factory, c, bill["id"], "bar_cancel") == []
    await _ok(await client.post(f"/pos/orders/{bill['id']}/refund", headers=pos, json={"manager_pin": "1234"}))
    assert await _stock(session_factory, c, "teh") == 500


# ── 10. The free item is sold out ───────────────────────────────────────────


NASI_TEH = dict(name="Beli nasi gratis teh", kind="bonus_item", item="nasi", bonus="teh")
TEH_11 = dict(name="Teh 1+1", kind="bonus_item", item="teh")


def _names(rows):
    return [(r["name"], D(r["quantity"])) for r in rows]


async def _guest_quote(client, c, *lines):
    return await _ok(await client.post(f"/menu/{c['menu']}/quote", json={"lines": [_body(c, l) for l in lines], "order_type": "dine_in"}))


async def _guest_order(client, c, *lines, quote, table="7", **extra):
    """As the phone does: with the total and the free items it showed."""
    return await client.post(f"/menu/{c['menu']}/orders", json={
        "lines": [_body(c, l) for l in lines], "order_type": "dine_in", "table_label": table, "expected_total": quote["total"],
        "expected_free": [{"item_id": b["item_id"], "quantity": b["quantity"]} for b in quote["bonus"]], **extra})


async def _card(client, c, name):
    return next(i for i in (await _ok(await client.get(f"/menu/{c['menu']}")))["items"] if i["name"] == name)


async def test_a_sold_out_free_item_is_not_promised_and_never_in_the_way(client, session_factory, shop):
    """Nasi 35.000 · PB1 3.500 = 38.500, with or without the free teh. Menu, cart, status, till and receipt say the teh is out."""
    c, pos = shop, _auth(shop["pos"])
    await _promo(session_factory, c, **NASI_TEH)
    await _set_stock(session_factory, c, "teh", 0)
    card = await _card(client, c, "Nasi")
    assert card["promos"] == [] and card["free_out"] == ["Teh"]
    quote = await _guest_quote(client, c, L("nasi"))
    assert quote["bonus"] == [] and quote["promos"] == [] and _names(quote["bonus_out"]) == [("Teh", 1)] and D(quote["total"]) == 38500
    placed = await _ok(await _guest_order(client, c, L("nasi"), quote=quote), 201)
    assert D(placed["total"]) == 38500 and _names(placed["bonus_out"]) == [("Teh", 1)]
    bill = await _ok(await client.post(f"/pos/open-orders/{placed['id']}/send", headers=pos, json={"rev": 0}))
    assert _names(bill["bonus_out"]) == [("Teh", 1)] and bill["bonus"] == [] and D(bill["subtotal"]) == 35000
    assert await _docs(session_factory, c, bill["id"], "bar_ticket") == []
    items, rows, total, added = add_up((await _docs(session_factory, c, bill["id"], "nota"))[0])
    assert (items, total, added) == (35000, 38500, 38500) and "Promo" not in rows
    till = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert _names(till["bonus_out"]) == [("Teh", 1)] and D(till["total"]) == 38500
    sold = await _ok(await _settle(client, c, bill, till))
    assert (D(sold["total"]), D(sold["promo_total"]), [l["item_name"] for l in sold["lines"]]) == (38500, 0, ["Nasi"])
    # The same at the counter and for a guest who takes it away.
    till = await _quote(client, c, [_till(c, L("nasi"))])
    assert _names(till["bonus_out"]) == [("Teh", 1)]
    sold = await _ok(await client.post("/pos/orders", headers=pos, json={
        "lines": [_till(c, L("nasi"))], "payments": [{"method": "cash", "amount": till["total"]}], "priced_at": till["priced_at"]}), 201)
    assert D(sold["total"]) == 38500
    away = await _ok(await client.post(f"/menu/{c['menu']}/orders", json={"lines": [_body(c, L("nasi"))], "order_type": "takeaway"}), 201)
    assert D((await _ok(await client.post(f"/pos/tickets/{away['id']}/settle", headers=pos, json={
        "payments": [{"method": "cash", "amount": "38500"}]})))["total"]) == 38500
    assert await _stock(session_factory, c, "teh") == 0


async def test_a_free_item_that_was_made_stays_free_when_it_sells_out(client, session_factory, shop):
    """One teh left and it goes to the table for free. The books then say 0: the bill is still paid, and the teh is on it.
    What the books no longer hold is not taken a second time."""
    c = shop
    await _promo(session_factory, c, **NASI_TEH)
    await _set_stock(session_factory, c, "teh", 1)
    first = await _open(client, c, L("nasi"), table="1")
    assert _names(first["bonus"]) == [("Teh", 1)] and first["bonus_out"] == []
    quote = await _quote(client, c, _as_loaded(first), bill=first)
    assert [l["promo_name"] for l in quote["lines"] if l["is_bonus"]] == ["Beli nasi gratis teh"] and quote["bonus_out"] == []
    # Someone counts the shelf (or sells it at the counter): nothing left.
    before = await _ledger(session_factory, c, "teh")
    await _set_stock(session_factory, c, "teh", 0)
    quote = await _quote(client, c, _as_loaded(first), bill=first)
    assert quote["bonus_out"] == []
    sold = await _ok(await _settle(client, c, first, quote))
    assert (D(sold["total"]), D(sold["promo_total"]), sorted(l["item_name"] for l in sold["lines"])) == (38500, 15000, ["Nasi", "Teh"])
    assert await _stock(session_factory, c, "teh") == 0 and await _ledger(session_factory, c, "teh") == before


async def test_it_sells_out_between_the_cart_and_the_order(client, session_factory, shop):
    """The phone showed a free teh. Before the order goes it is out: nothing is ordered, the guest reads why, and the
    second tap orders at the very total of the first."""
    c = shop
    await _promo(session_factory, c, **NASI_TEH)
    shown = await _guest_quote(client, c, L("nasi"))
    assert _names(shown["bonus"]) == [("Teh", 1)]
    await _set_stock(session_factory, c, "teh", 0)
    refused = await _guest_order(client, c, L("nasi"), quote=shown)
    assert refused.status_code == 409 and "Teh gratis" in refused.json()["detail"] and "habis" in refused.json()["detail"]
    assert await _db(session_factory, c, lambda s: _count_orders(s)) == 0
    again = await _guest_quote(client, c, L("nasi"))
    assert D(again["total"]) == D(shown["total"]) == 38500 and again["bonus"] == []
    placed = await _ok(await _guest_order(client, c, L("nasi"), quote=again), 201)
    assert D(placed["total"]) == 38500
    # Another round from the same phone is told the same way.
    await _set_stock(session_factory, c, "teh", 5)
    shown = await _guest_quote(client, c, L("nasi"))
    await _set_stock(session_factory, c, "teh", 0)
    more = {"key": placed["access_key"], "lines": [_body(c, L("nasi"))], "expected_total": shown["total"],
            "expected_free": [{"item_id": b["item_id"], "quantity": b["quantity"]} for b in shown["bonus"]]}
    refused = await client.post(f"/menu/{c['menu']}/orders/{placed['id']}/lines", json=more)
    assert refused.status_code == 409 and "Teh gratis" in refused.json()["detail"]
    grown = await _ok(await client.post(f"/menu/{c['menu']}/orders/{placed['id']}/lines", json={**more, "expected_free": []}))
    assert D(grown["total"]) == 77000


async def test_the_last_one_of_buy_one_get_one_can_be_bought(client, session_factory, shop):
    """One teh left: 15.000 · PB1 1.500 = 16.500, and no free one. At the table, from the phone and at the counter."""
    c, pos = shop, _auth(shop["pos"])
    await _promo(session_factory, c, **TEH_11)
    for road in ("table", "phone", "counter"):
        await _set_stock(session_factory, c, "teh", 1)
        assert (await _card(client, c, "Teh"))["free_out"] == ["Teh"]
        if road == "counter":
            till = await _quote(client, c, [_till(c, L("teh"))])
            sold = await _ok(await client.post("/pos/orders", headers=pos, json={
                "lines": [_till(c, L("teh"))], "payments": [{"method": "cash", "amount": till["total"]}], "priced_at": till["priced_at"]}), 201)
        else:
            if road == "phone":
                shown = await _guest_quote(client, c, L("teh"))
                assert shown["bonus"] == [] and _names(shown["bonus_out"]) == [("Teh", 1)]
                placed = await _ok(await _guest_order(client, c, L("teh"), quote=shown, table="8"), 201)
                bill = await _ok(await client.post(f"/pos/open-orders/{placed['id']}/send", headers=pos, json={"rev": 0}))
            else:
                bill = await _open(client, c, L("teh"))
            till = await _quote(client, c, _as_loaded(bill), bill=bill)
            sold = await _ok(await _settle(client, c, bill, till))
        assert _names(till["bonus_out"]) == [("Teh", 1)]
        assert (D(sold["total"]), len(sold["lines"])) == (16500, 1), road
        assert await _stock(session_factory, c, "teh") == 0


async def test_back_in_stock_the_promise_returns_and_the_old_table_keeps_its_note(client, session_factory, shop):
    c = shop
    await _promo(session_factory, c, **NASI_TEH)
    await _set_stock(session_factory, c, "teh", 0)
    old = await _open(client, c, L("nasi"), table="1")
    assert _names(old["bonus_out"]) == [("Teh", 1)]
    await _set_stock(session_factory, c, "teh", 20)
    card = await _card(client, c, "Nasi")
    assert card["promos"] == ["Beli nasi gratis teh"] and card["free_out"] == []
    assert _names((await _guest_quote(client, c, L("nasi")))["bonus"]) == [("Teh", 1)]
    # The table that was served without it: staff settled that by hand, so the app does not add it later.
    old = await _add(client, c, old, KOPI)
    assert _names(old["bonus_out"]) == [("Teh", 1)] and old["bonus"] == []
    assert _slip_items((await _docs(session_factory, c, old["id"], "bar_ticket"))[0]) == [("1", "Kopi", None)]
    quote = await _quote(client, c, _as_loaded(old), bill=old)
    assert _names(quote["bonus_out"]) == [("Teh", 1)]
    sold = await _ok(await _settle(client, c, old, quote))
    assert D(sold["total"]) == 60500 and len(sold["lines"]) == 2                   # 55.000 · PB1 5.500
    new = await _open(client, c, L("nasi"), table="1")
    assert _names(new["bonus"]) == [("Teh", 1)] and new["bonus_out"] == []


async def test_two_tables_and_one_last_free_item(client, session_factory, shop):
    """Both phones were promised it. The cashier sends both at once: one table gets it, the other is told, both can pay."""
    c = shop
    await _promo(session_factory, c, **NASI_TEH)
    await _set_stock(session_factory, c, "teh", 1)
    placed = []
    for table in ("1", "2"):
        quote = await _guest_quote(client, c, L("nasi"))
        assert _names(quote["bonus"]) == [("Teh", 1)]
        placed.append(await _ok(await _guest_order(client, c, L("nasi"), quote=quote, table=table), 201))
    sent = [await _ok(r) for r in await asyncio.gather(*(
        client.post(f"/pos/open-orders/{p['id']}/send", headers=_auth(c[t]), json={"rev": 0}) for p, t in zip(placed, ("pos", "pos2"))))]
    assert sorted(len(b["bonus"]) for b in sent) == [0, 1] and sorted(len(b["bonus_out"]) for b in sent) == [0, 1]
    slips = [d for b in sent for d in await _docs(session_factory, c, b["id"], "bar_ticket")]
    assert len(slips) == 1
    told = next(p for p, b in zip(placed, sent) if b["bonus_out"])
    phone = await _ok(await client.get(f"/menu/{c['menu']}/orders/{told['id']}?key={told['access_key']}"))
    assert phone["bonus"] == [] and _names(phone["bonus_out"]) == [("Teh", 1)] and D(phone["total"]) == 38500
    for b in sent:
        quote = await _quote(client, c, _as_loaded(b), bill=b)
        assert D((await _ok(await _settle(client, c, b, quote)))["total"]) == 38500
    assert await _stock(session_factory, c, "teh") == 0


async def test_two_tills_sell_the_last_free_item_at_the_counter(client, session_factory, shop):
    c = shop
    await _promo(session_factory, c, **NASI_TEH)
    await _set_stock(session_factory, c, "teh", 1)
    quote = await _quote(client, c, [_till(c, L("nasi"))])
    body = {"lines": [_till(c, L("nasi"))], "payments": [{"method": "cash", "amount": quote["total"]}], "priced_at": quote["priced_at"]}
    sold = [await _ok(r, 201) for r in await asyncio.gather(*(client.post("/pos/orders", headers=_auth(c[t]), json=body) for t in ("pos", "pos2")))]
    assert sorted(len(s["lines"]) for s in sold) == [1, 2] and {D(s["total"]) for s in sold} == {D(38500)}
    assert sorted(len(s["bonus_out"]) for s in sold) == [0, 1]
    assert await _stock(session_factory, c, "teh") == 0
    # The sale keeps it, and its receipt does not claim it.
    for s in sold:
        kept = (await _db(session_factory, c, lambda x, i=uuid.UUID(s["id"]): x.get(Order, i))).cart
        assert [b["item_name"] for b in (kept or {}).get("bonus_out", [])] == [b["name"] for b in s["bonus_out"]]
        paper = (await _docs(session_factory, c, s["id"], "receipt"))[0]
        assert ("Teh" in [b["name"] for b in paper["blocks"] if b["t"] == "item_priced"]) == (s["bonus_out"] == [])


async def test_two_tills_sell_the_last_one_of_buy_one_get_one(client, session_factory, shop):
    """One teh left, two tills charge for it at the same moment: one sells it (15.000 · PB1 1.500 = 16.500), the other is
    refused because the paid one is not there. The books end at 0, never below."""
    c = shop
    await _promo(session_factory, c, **TEH_11)
    await _set_stock(session_factory, c, "teh", 1)
    quote = await _quote(client, c, [_till(c, L("teh"))])
    assert D(quote["total"]) == 16500
    body = {"lines": [_till(c, L("teh"))], "payments": [{"method": "cash", "amount": quote["total"]}], "priced_at": quote["priced_at"]}
    rs = await asyncio.gather(*(client.post("/pos/orders", headers=_auth(c[t]), json=body) for t in ("pos", "pos2")))
    assert sorted(r.status_code for r in rs) == [201, 409]
    sold = next(r.json() for r in rs if r.status_code == 201)
    assert [l["item_name"] for l in sold["lines"]] == ["Teh"] and [b["name"] for b in sold["bonus_out"]] == ["Teh"]
    assert await _stock(session_factory, c, "teh") == 0


async def test_a_free_drink_made_to_order_without_its_beans(client, session_factory, shop):
    """Kopi is made from Kacang here. No beans: nothing free, and the nasi is sold. The beans run out after it was served:
    the bill is paid and the beans that are not there are not taken."""
    c = shop
    from app.models import ItemVariant
    from app.services.catalog import set_recipe_line

    async def recipe(s):
        await set_recipe_line(s, await s.get(ItemVariant, c["standar"]), await s.get(Item, c["kacang"]), quantity=D("0.02"))
    await _db(session_factory, c, recipe)
    await _promo(session_factory, c, name="Nasi gratis kopi", kind="bonus_item", item="nasi", bonus="kopi")
    await _set_stock(session_factory, c, "kacang", "0.03")
    first = await _open(client, c, L("nasi"), table="1")
    assert _names(first["bonus"]) == [("Kopi", 1)]
    await _set_stock(session_factory, c, "kacang", "0.01")
    second = await _open(client, c, L("nasi"), table="2")
    assert second["bonus"] == [] and _names(second["bonus_out"]) == [("Kopi", 1)]
    for bill in (first, second):
        quote = await _quote(client, c, _as_loaded(bill), bill=bill)
        assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 38500
    assert await _stock(session_factory, c, "kacang") == 0


async def test_part_of_the_free_items_is_left(client, session_factory, shop):
    """3 nasi earn 3 teh, 2 are left: 2 go out, 1 is said to be out. One nasi cancelled: the missing one is no longer owed,
    the two that were made stay. Cancel another: the bar hears about one teh."""
    c = shop
    await _promo(session_factory, c, **NASI_TEH)
    await _set_stock(session_factory, c, "teh", 2)
    bill = await _open(client, c, L("nasi", 3))
    assert _names(bill["bonus"]) == [("Teh", 2)] and _names(bill["bonus_out"]) == [("Teh", 1)]
    await _take_all(client, session_factory, c)
    bill = await _cancel(client, c, bill, "Nasi", "1")
    assert _names(bill["bonus"]) == [("Teh", 2)] and bill["bonus_out"] == []
    assert await _docs(session_factory, c, bill["id"], "bar_cancel") == []
    bill = await _cancel(client, c, bill, "Nasi", "1")
    assert _names(bill["bonus"]) == [("Teh", 1)]
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_cancel"))[0]) == [("1", "Teh", "promo: Beli nasi gratis teh")]
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 38500
    assert await _stock(session_factory, c, "teh") == 1


# ── 11. An item keeps the price it was sent at ──────────────────────────────


async def _price(session_factory, c, item, price, *, shot=None):
    async def run(s):
        from app.models import ItemVariant, Modifier
        await s.execute(update(Item).where(Item.id == c[item]).values(sell_price=D(price)))
        await s.execute(update(ItemVariant).where(ItemVariant.item_id == c[item]).values(sell_price=D(price)))
        if shot is not None:
            await s.execute(update(Modifier).where(Modifier.id == c["shot"]).values(price_delta=D(shot)))
    await _db(session_factory, c, run)


async def test_a_price_raised_during_the_meal_counts_for_the_next_round(client, session_factory, shop):
    """Kopi 20.000 + shot 5.000 = 25.000 is on the table. The owner makes them 24.000 and 8.000. The next one costs 32.000:
    57.000 · PB1 5.700 = 62.700, and the second table bill says where every rupiah comes from."""
    c, pos = shop, _auth(shop["pos"])
    kopi = L("kopi", size="standar", mods=("panas", "shot"))
    bill = await _open(client, c, kopi)
    assert D(bill["total"]) == 27500
    await _price(session_factory, c, "kopi", 24000, shot=8000)
    bill = await _ok(await client.get(f"/pos/open-orders/{bill['id']}", headers=pos))
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert bill["price_changes"] == [] and D(bill["total"]) == D(quote["total"]) == 27500
    bill = await _add(client, c, bill, kopi)
    assert D(bill["total"]) == 62700
    items, rows, total, added = add_up((await _docs(session_factory, c, bill["id"], "nota"))[1])
    assert (items, rows["Pesanan sebelumnya"], rows["Pesanan ini"], rows["Subtotal"], total, added) == (32000, 25000, 32000, 57000, 62700, 62700)
    # Another cancel and "perbarui harga" leave the first one alone too.
    bill = await _ok(await client.post(f"/pos/open-orders/{bill['id']}/reprice", headers=pos, json={"rev": bill["rev"]}))
    assert D(bill["total"]) == 62700
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    sold = await _ok(await _settle(client, c, bill, quote))
    assert D(sold["total"]) == 62700 and [D(l["unit_price"]) for l in sold["lines"]] == [25000, 32000]
    assert [[D(m["price_delta"]) for m in l["modifiers"]] for l in sold["lines"]] == [[0, 5000], [0, 8000]]
    items, rows, total, added = add_up((await _docs(session_factory, c, bill["id"], "receipt"))[0])
    assert (items, total, added) == (57000, 62700, 62700)


async def test_a_size_or_option_taken_off_the_menu_does_not_block_a_served_table(client, session_factory, shop):
    c = shop
    bill = await _open(client, c, L("kopi", size="large", mods=("panas", "shot")))      # 30.000 · PB1 3.000
    async def off(s):
        from app.models import ItemVariant, Modifier
        await s.execute(update(ItemVariant).where(ItemVariant.id == c["large"]).values(is_active=False))
        await s.execute(update(Modifier).where(Modifier.id == c["shot"]).values(is_active=False))
    await _db(session_factory, c, off)
    bill = await _add(client, c, bill, L("teh"))                                        # 45.000 · PB1 4.500
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 49500


async def test_what_waits_unsent_still_asks_before_a_new_price(client, session_factory, shop):
    """Nothing was made yet: the guest hears the new price before it goes on the bill, as before."""
    c, pos = shop, _auth(shop["pos"])
    placed = await _ok(await client.post(f"/menu/{c['menu']}/orders", json={"lines": [_body(c, L("nasi"))], "order_type": "takeaway"}), 201)
    await _price(session_factory, c, "nasi", 40000)
    asked = await client.post(f"/pos/tickets/{placed['id']}/settle", headers=pos, json={"payments": [{"method": "cash", "amount": "38500"}]})
    assert asked.status_code == 409 and "Harga berubah" in asked.json()["detail"]


# ── 12. The manager's PIN comes before the guest sees the discount ──────────


async def test_a_discount_on_a_table_needs_the_pin_before_it_prints(client, session_factory, shop):
    """Nasi 35.000 − 20.000 = 15.000 · PB1 1.500 = 16.500. Asked once: at the send, not again at payment."""
    c, pos = shop, _auth(shop["pos"])
    body = {"lines": [_till(c, L("nasi", off=20000))], "order_type": "dine_in", "table_label": "7", "send": True}
    for pin, word in ((None, "perlu PIN"), ("9999", "PIN manajer salah")):
        refused = await client.post("/pos/drafts", headers=pos, json={**body, "manager_pin": pin})
        assert refused.status_code == 403 and word in refused.json()["detail"]
    assert await _db(session_factory, c, lambda s: _count_orders(s)) == 0 and await _db(session_factory, c, _count_jobs) == 0
    bill = await _ok(await client.post("/pos/drafts", headers=pos, json={**body, "manager_pin": "1234"}), 201)
    assert D(bill["total"]) == 16500 and bill["lines"][0]["discount_approved"] is True
    # A round without a discount asks nothing; one with its own discount does, also for a parked bill that is sent later.
    bill = await _add(client, c, bill, L("teh"))
    parked = await _add(client, c, bill, L("teh", off=1000), send=False)
    refused = await client.post(f"/pos/open-orders/{bill['id']}/send", headers=pos, json={"rev": parked["rev"]})
    assert refused.status_code == 403
    bill = await _ok(await client.post(f"/pos/open-orders/{bill['id']}/send", headers=pos, json={"rev": parked["rev"], "manager_pin": "1234"}))
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D(quote["total"]) == 48400                                                    # 65.000 − 21.000 = 44.000 · 4.400
    sold = await _ok(await _settle(client, c, bill, quote))
    assert D(sold["total"]) == 48400
    async def trail(s):
        from app.models import Approval
        return [(D(a.amount), a.requested_by) for a in (await s.execute(select(Approval).where(Approval.order_id == uuid.UUID(sold["id"])))).scalars()]
    assert await _db(session_factory, c, trail) == [(21000, c["sari"])]


async def test_a_new_discount_at_payment_still_asks(client, session_factory, shop):
    c = shop
    bill = await _open(client, c, L("nasi", off=5000), pin="1234")
    quote = await _quote(client, c, _as_loaded(bill), bill=bill, bill_discount="1000")
    assert (await _settle(client, c, bill, quote, bill_discount="1000")).status_code == 403
    sold = await _ok(await _settle(client, c, bill, quote, bill_discount="1000", manager_pin="1234"))
    async def trail(s):
        from app.models import Approval
        return sorted(D(a.amount) for a in (await s.execute(select(Approval).where(Approval.order_id == uuid.UUID(sold["id"])))).scalars())
    assert D(sold["total"]) == 31900 and await _db(session_factory, c, trail) == [1000, 5000]


async def test_without_the_pin_setting_nothing_is_asked(client, session_factory, shop):
    c = shop
    async def off(s):
        await s.execute(update(PricingSettings).where(PricingSettings.business_id == c["bid"]).values(discount_requires_pin=False))
    await _db(session_factory, c, off)
    bill = await _open(client, c, L("nasi", off=5000))
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 33000


async def _count_jobs(s):
    return (await s.execute(select(func.count(PrintJob.id)))).scalar_one()


# ── 13. Whole portions, half portions and rounding ──────────────────────────


@pytest.mark.parametrize("quantity", ["0.00001", "0.5", "1.5", "0"])
async def test_a_guest_orders_whole_portions(client, shop, quantity):
    c = shop
    line = {**_body(c, L("nasi")), "quantity": quantity}
    placed = await _ok(await client.post(f"/menu/{c['menu']}/orders", json={"lines": [_body(c, L("nasi"))], "order_type": "dine_in", "table_label": "7"}), 201)
    for path, body in (("quote", {}), ("orders", {}), (f"orders/{placed['id']}/lines", {"key": placed["access_key"]})):
        refused = await client.post(f"/menu/{c['menu']}/{path}", json={**body, "lines": [line], "order_type": "dine_in"})
        assert refused.status_code == 422 and "jumlah" in refused.json()["detail"]


async def test_half_a_portion_that_is_free_with_rounding_on(client, session_factory, shop):
    """Kacang 17.500 per kg, free (100%), 0,125 kg = 2.187,50. Nasi 35.000 · PB1 3.500 = 38.500. Rounding to 100."""
    c, pos = shop, _auth(shop["pos"])
    await _promo(session_factory, c, name="Kacang gratis", kind="percent_off", value=D(1), item="kacang")
    await _promo(session_factory, c, name="Kacang 1+0,125", kind="bonus_item", item="nasi", bonus="kacang", bonus_quantity=D("0.125"))
    async def rounding(s):
        await s.execute(update(PricingSettings).where(PricingSettings.business_id == c["bid"]).values(rounding_unit=D(100)))
    await _db(session_factory, c, rounding)
    lines = (L("nasi"), L("kacang", "0.125"))
    till = await _quote(client, c, [_till(c, l) for l in lines])
    assert D(till["total"]) == 38500
    bill = await _open(client, c, *lines)
    assert D(bill["total"]) == 38500
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    assert D((await _ok(await _settle(client, c, bill, quote)))["total"]) == 38500


async def test_two_half_rupiahs_on_paper_still_make_the_subtotal(client, session_factory, shop):
    """0,125 kg of 17.500 is 2.187,50, on two lines: 4.375 · PB1 437,50 · 4.812,50, rounded to 100 = 4.800.
    Paper has no cents: 2.188 + 2.187, not 2.188 twice. A third one: 6.562,50 = 6.563, of which 4.375 came earlier."""
    c = shop
    async def rounding(s):
        await s.execute(update(PricingSettings).where(PricingSettings.business_id == c["bid"]).values(rounding_unit=D(100)))
    await _db(session_factory, c, rounding)
    bill = await _open(client, c, L("kacang", "0.125"), L("kacang", "0.125"))
    bill = await _add(client, c, bill, L("kacang", "0.125"))
    quote = await _quote(client, c, _as_loaded(bill), bill=bill)
    sold = await _ok(await _settle(client, c, bill, quote))
    first, second = await _docs(session_factory, c, bill["id"], "nota")
    items, rows, total, added = add_up(first)
    assert (items, rows["Subtotal"], total, added) == (4375, 4375, 4800, 4800)
    items, rows, total, added = add_up(second)
    assert (items, rows["Pesanan sebelumnya"], rows["Subtotal"], total, added) == (2188, 4375, 6563, 7200, 7200)
    items, rows, total, added = add_up((await _docs(session_factory, c, sold["id"], "receipt"))[0])
    assert (items, rows["Subtotal"], total, added) == (6563, 6563, 7200, 7200)


async def test_half_portions_with_an_odd_price_make_the_subtotal_on_the_receipt(client, session_factory, shop):
    """0,5 kg of 33.333 is 16.666,50. Without rounding to 100 each line is a whole 16.667, as the till shows it: three make
    50.001, less 1.000 on the last one 49.001 · PB1 4.900 = 53.901."""
    c = shop
    await _price(session_factory, c, "kacang", 33333)
    lines = [_till(c, l) for l in (L("kacang", "0.5"), L("kacang", "0.5"), L("kacang", "0.5", off=1000))]
    sold = await _ok(await client.post("/pos/orders", headers=_auth(c["pos"]), json={
        "lines": lines, "payments": [{"method": "cash", "amount": "53901"}], "manager_pin": "1234"}), 201)
    receipt = (await _docs(session_factory, c, sold["id"], "receipt"))[0]
    assert [b["amount"] for b in receipt["blocks"] if b["t"] == "item_priced"] == ["16.667"] * 3
    items, rows, total, added = add_up(receipt)
    assert rows == {"Subtotal": 50001, "Diskon": -1000, "PB1 10%": 4900} and (items, total, added) == (50001, 53901, 53901)


async def test_a_price_that_cannot_be_worked_out_is_said_in_words_to_a_guest(client, session_factory, shop, monkeypatch):
    c = shop
    from app.services import billing
    from app.services.pricing import PricingInvalid

    placed = await _ok(await client.post(f"/menu/{c['menu']}/orders", json={"lines": [_body(c, L("nasi"))], "order_type": "dine_in", "table_label": "7"}), 201)

    def broken(*a, **kw):
        raise PricingInvalid("promo")
    monkeypatch.setattr(billing, "price_order", broken)
    for path, body in (("quote", {}), ("orders", {}), (f"orders/{placed['id']}/lines", {"key": placed["access_key"]})):
        refused = await client.post(f"/menu/{c['menu']}/{path}", json={**body, "lines": [_body(c, L("nasi"))], "order_type": "dine_in"})
        assert refused.status_code == 422 and "kasir" in refused.json()["detail"]


# ── 14. Three pieces that could be undone without a test noticing ───────────


async def test_an_item_discount_counts_for_what_a_round_earns(client, session_factory, shop):
    """2 nasi 70.000 less 25.000 is 45.000: under the 50.000, so no free teh goes to the bar."""
    c = shop
    await _promo(session_factory, c, **TEH_50)
    bill = await _open(client, c, L("nasi", 2, off=25000), pin="1234")
    assert await _docs(session_factory, c, bill["id"], "bar_ticket") == [] and bill["bonus"] == []
    assert D(bill["total"]) == 49500


async def test_half_a_rupiah_of_a_promo_goes_up(client, session_factory, shop):
    """2,5% of 15.020 is 375,5 and of 15.060 is 376,5. Half up gives 376 and 377; rounding to even would give 376 twice."""
    c = shop
    await _promo(session_factory, c, name="Teh 2,5%", kind="percent_off", value=D("0.025"), item="teh")
    for price, off in ((15020, 376), (15060, 377)):
        await _price(session_factory, c, "teh", price)
        assert D((await _quote(client, c, [_till(c, L("teh"))]))["promo_total"]) == off


async def test_a_reprinted_old_receipt_keeps_its_own_tax_words_on_paper(client, session_factory, shop):
    """Sold at 10% on top while the café asks the customer first; printed after the owner moved to 11% included."""
    c, pos = shop, _auth(shop["pos"])
    async def ask(s):
        await s.execute(update(Business).where(Business.id == c["bid"]).values(receipt_mode="ask"))
    await _db(session_factory, c, ask)
    sold = await _ok(await client.post("/pos/orders", headers=pos, json={"lines": [_till(c, L("nasi"))], "payments": [{"method": "cash", "amount": "38500"}]}), 201)
    async def new_tax(s):
        await s.execute(update(PricingSettings).where(PricingSettings.business_id == c["bid"]).values(tax_rate=D("0.11"), tax_inclusive=True))
    await _db(session_factory, c, new_tax)
    await _ok(await client.post(f"/pos/orders/{sold['id']}/receipt-choice", headers=pos, json={"choice": "paper"}))
    items, rows, total, added = add_up((await _docs(session_factory, c, sold["id"], "receipt"))[0])
    assert rows == {"Subtotal": 35000, "PB1 10%": 3500} and (total, added) == (38500, 38500)


# ── 15. What the guest confirms is what the bill rises by ───────────────────


def _on(placed):
    """This phone adds to its own bill."""
    return {"order_id": placed["id"], "key": placed["access_key"]}


async def _ask(client, c, *lines, **where):
    """The cart asks for the price of a round together with the bill it joins."""
    return await _ok(await client.post(f"/menu/{c['menu']}/quote", json={"lines": [_body(c, l) for l in lines], "order_type": "dine_in", **where}))


async def _confirm(client, c, *lines, quote, where, **extra):
    """The guest sends what the cart showed: on their own bill with its key, otherwise as an order for the table."""
    body = {"lines": [_body(c, l) for l in lines], "expected_total": quote["total"], "whole_bill": True,
            "expected_free": [{"item_id": b["item_id"], "quantity": b["quantity"]} for b in quote["bonus"]], **extra}
    if "key" in where:
        return await client.post(f"/menu/{c['menu']}/orders/{where['order_id']}/lines", json={**body, "key": where["key"]})
    return await client.post(f"/menu/{c['menu']}/orders", json={**body, "order_type": "dine_in", **where})


async def _bill(client, c, order_id):
    return await _ok(await client.get(f"/pos/open-orders/{order_id}", headers=_auth(c["pos"])))


async def _send(client, c, order_id):
    bill = await _bill(client, c, order_id)
    return await _ok(await client.post(f"/pos/open-orders/{order_id}/send", headers=_auth(c["pos"]), json={"rev": bill["rev"]}))


def _rows_add_up(quote):
    """The rows under the cart make its total (PB1 on top of the price)."""
    return D(quote["subtotal"]) - D(quote["promo_total"]) + D(quote["service_charge"]) + D(quote["tax_total"]) + D(quote["rounding"]) == D(quote["total"])


OFF_20 = dict(name="Potong 20rb", kind="amount_off", value=D(20000))
OFF_20_50 = dict(OFF_20, name="Potong 20rb min 50rb", conditions=[{"kind": "min_spend", "amount": 50000}])

ROUNDS = {
    # 35.000 − 20.000 = 15.000 · 16.500. Once per bill, so the next nasi is 35.000 · PB1 3.500.
    "off the bill, used up": ([OFF_20], {}, [L("nasi")], 16500, [L("nasi")], 38500, []),
    # 35.000 · 38.500. With the teh exactly 50.000: 30.000 · 33.000. The bill goes down by 5.500.
    "minimum reached by this round": ([OFF_20_50], {}, [L("nasi")], 38500, [L("teh")], -5500, []),
    # 35.000 · 38.500. With the kopi 55.000 − 20.000 = 35.000 · 38.500: nothing is added.
    "minimum passed by this round": ([OFF_20_50], {}, [L("nasi")], 38500, [KOPI], 0, []),
    # The free teh went with the first nasi.
    "free item, used up": ([dict(NASI_TEH, max_per_order=1)], {}, [L("nasi")], 38500, [L("nasi")], 38500, []),
    "free item, no limit": ([NASI_TEH], {}, [L("nasi")], 38500, [L("nasi", 2)], 77000, [("Teh", 2)]),
    # 15.000 · 16.500. Two teh: 30.000 − 4.000 = 26.000 · 28.600. The second one adds 12.100.
    "off for every two": ([dict(name="Teh hemat", kind="amount_off", value=D(4000), item="teh", conditions=[{"kind": "multiples", "quantity": 2}])], {},
                          [L("teh")], 16500, [L("teh")], 12100, []),
    # 15.000 · service 750 · PB1 1.575 = 17.325 → 17.000. Two: 30.000 · 1.500 · 3.150 = 34.650 → 35.000. The second adds 18.000.
    "service, tax and rounding of the whole bill": ([], dict(service_charge_rate=D("0.05"), service_before_tax=True, rounding_unit=D(1000)),
                                                    [L("teh")], 17000, [L("teh")], 18000, []),
}


@pytest.mark.parametrize("name", ROUNDS)
async def test_a_round_costs_what_the_cart_says_on_every_road(client, session_factory, shop, name):
    """The same phone (before and after the first round went to the kitchen), a second phone, a phone at a table the
    cashier opened, and the cashier: all see before they send what the bill then rises by."""
    c = shop
    promos, settings, first, start, second, rise, free = ROUNDS[name]
    await _prepare(session_factory, c, Case(name, first, 0, 0, promos=promos, settings=settings))
    for table, road in enumerate(("same phone", "same phone, sent", "second phone", "opened at the counter", "cashier"), 1):
        table = {"table_label": f"Meja {table}"}
        if road in ("opened at the counter", "cashier"):
            order_id, where = (await _open(client, c, *first, table=table["table_label"]))["id"], table
        else:
            quote = await _ask(client, c, *first, **table)
            assert D(quote["total"]) == start and quote["joins"] is False, road
            placed = await _ok(await _confirm(client, c, *first, quote=quote, where=table), 201)
            order_id, where = placed["id"], table if road == "second phone" else _on(placed)
            if road == "same phone, sent":
                await _send(client, c, order_id)
        before = await _bill(client, c, order_id)
        assert D(before["total"]) == start, road
        if road == "cashier":
            till = await _quote(client, c, _as_loaded(before) + [_till(c, l) for l in second], bill=before)
            after = await _add(client, c, before, *second)
            assert D(till["total"]) == D(after["total"]) == start + rise
            continue
        quote = await _ask(client, c, *second, **where)
        assert (D(quote["total"]), _names(quote["bonus"]), quote["joins"]) == (rise, free, True), road
        assert _rows_add_up(quote), (road, quote)
        await _ok(await _confirm(client, c, *second, quote=quote, where=where), 200 if "key" in where else 201)
        after = await _bill(client, c, order_id)
        assert D(after["total"]) - D(before["total"]) == rise, road
        given = {n: q for n, q in _names(after["bonus"])}
        for n, q in _names(before["bonus"]):
            given[n] -= q
        assert {n: q for n, q in given.items() if q} == dict(free), road
        assert D((await _send(client, c, order_id))["total"]) == start + rise, road


async def test_happy_hour_over_or_a_promo_changed_or_stopped_between_the_rounds(client, session_factory, shop):
    """Nasi 35.000 with 10% off: 31.500 · 34.650. Then the promo ends, says 50%, or is stopped. The first nasi keeps its
    3.500 off; the second costs 38.500, or 17.500 · 19.250 at 50%."""
    c = shop
    async def change(s, promo, **kw):
        await update_promo(s, await s.get(Promo, promo), **kw)
    for table, kw, rise in (("1", dict(conditions=[{"kind": "date_range", "starts_at": None, "ends_at": ago(seconds=1)}]), 38500),
                            ("2", dict(value=D("0.50")), 19250), ("3", dict(is_active=False), 38500)):
        promo = await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
        where = {"table_label": table}
        placed = await _ok(await _confirm(client, c, L("nasi"), quote=await _ask(client, c, L("nasi"), **where), where=where), 201)
        assert D(placed["total"]) == 34650
        shown = await _ask(client, c, L("nasi"), **_on(placed))
        assert D(shown["total"]) == 34650
        await _db(session_factory, c, lambda s: change(s, promo, **kw))
        # Between the cart and the tap: refused with the new amount, nothing on the bill.
        refused = await _confirm(client, c, L("nasi"), quote=shown, where=_on(placed))
        assert refused.status_code == 409 and _rp_text(rise) in refused.json()["detail"] and _rp_text(34650) in refused.json()["detail"]
        assert D((await _bill(client, c, placed["id"]))["total"]) == 34650
        quote = await _ask(client, c, L("nasi"), **_on(placed))
        assert D(quote["total"]) == rise and _rows_add_up(quote)
        grown = await _ok(await _confirm(client, c, L("nasi"), quote=quote, where=_on(placed)))
        assert D(grown["total"]) == 34650 + rise
        await _db(session_factory, c, lambda s: change(s, promo, is_active=False))


def _rp_text(n):
    return f"Rp {n:,}".replace(",", ".")


def test_a_promo_changed_during_the_meal_does_not_take_the_first_rounds_discount():
    """5.000 off one nasi per bill; the owner makes it 10.000 and gives it another name. The nasi ordered under the old
    terms keeps its 5.000 and has used the one time, whichever version sorts first."""
    from app.services.promos import CartLine, PromoRule, apply_promos

    nasi, promo = uuid.uuid4(), uuid.uuid4()
    for new_name in ("Nasi hemat", "AAA", "ZZZ"):
        for value in range(6000, 6020):
            old = PromoRule(promo, "Nasi hemat", "amount_off", D(5000), nasi, max_per_order=1)
            new = PromoRule(promo, new_name, "amount_off", D(value), nasi, max_per_order=1)
            lines = [CartLine(nasi, D(35000), D(1), promos=frozenset({r.key})) for r in (old, new)]
            off = apply_promos(lines, [new, old], at_utc=datetime.now(timezone.utc), tz="UTC").line_discounts
            assert off == [5000, 0], (new_name, value)


async def test_another_phone_was_faster(client, session_factory, shop):
    """Nasi on the table, 38.500; 20.000 off from 50.000. Phone A is shown 0 for a kopi (55.000 − 20.000 = 35.000). Phone B
    orders a teh first: 50.000 − 20.000 = 30.000 · 33.000. The kopi now adds its full 20.000 · 22.000: A reads that and
    confirms again."""
    c = shop
    await _promo(session_factory, c, **OFF_20_50)
    bill = await _open(client, c, L("nasi"))
    where = {"table_label": "7"}
    a, b = await _ask(client, c, KOPI, **where), await _ask(client, c, L("teh"), **where)
    assert (D(a["total"]), D(b["total"])) == (0, -5500)
    await _ok(await _confirm(client, c, L("teh"), quote=b, where=where), 201)
    refused = await _confirm(client, c, KOPI, quote=a, where=where)
    assert refused.status_code == 409 and refused.json()["detail"].startswith("Total pesananmu berubah: sekarang Rp 22.000, tadi Rp 0.")
    now = await _bill(client, c, bill["id"])
    assert D(now["total"]) == 33000 and len(now["lines"]) == 2
    a = await _ask(client, c, KOPI, **where)
    assert D(a["total"]) == 22000
    await _ok(await _confirm(client, c, KOPI, quote=a, where=where), 201)
    assert D((await _bill(client, c, bill["id"]))["total"]) == 55000


async def test_two_phones_at_an_empty_table(client, session_factory, shop):
    """Both are shown 16.500 (35.000 − 20.000 · PB1). The promo is for one of them; the other is asked again, at 38.500."""
    c = shop
    await _promo(session_factory, c, **OFF_20)
    where = {"table_label": "7"}
    quotes = [await _ask(client, c, L("nasi"), **where) for _ in range(2)]
    assert [D(q["total"]) for q in quotes] == [16500, 16500]
    first = await _ok(await _confirm(client, c, L("nasi"), quote=quotes[0], where=where), 201)
    refused = await _confirm(client, c, L("nasi"), quote=quotes[1], where=where)
    assert refused.status_code == 409 and "sekarang Rp 38.500, tadi Rp 16.500" in refused.json()["detail"]
    assert D((await _bill(client, c, first["id"]))["total"]) == 16500


async def test_the_table_paid_before_the_round_was_sent(client, session_factory, shop):
    """Shown 0 on the open bill (55.000 − 20.000 = 35.000, the nasi alone was that too). The table pays: the kopi is an order
    of its own now, 20.000 · 22.000, and not one rupiah of that without asking."""
    c = shop
    await _promo(session_factory, c, **OFF_20_50)
    bill = await _open(client, c, L("nasi"))
    where = {"table_label": "7"}
    quote = await _ask(client, c, KOPI, **where)
    assert (D(quote["total"]), quote["joins"]) == (0, True)
    await _ok(await client.post(f"/pos/tickets/{bill['id']}/settle", headers=_auth(c["pos"]), json={"rev": bill["rev"], "payments": [{"method": "cash", "amount": "38500"}]}))
    refused = await _confirm(client, c, KOPI, quote=quote, where=where)
    assert refused.status_code == 409 and "sekarang Rp 22.000, tadi Rp 0." in refused.json()["detail"]
    quote = await _ask(client, c, KOPI, **where)
    assert (D(quote["total"]), quote["joins"]) == (22000, False)
    placed = await _ok(await _confirm(client, c, KOPI, quote=quote, where=where), 201)
    assert D(placed["total"]) == 22000 and placed["id"] != bill["id"]


async def test_a_page_from_before_this_is_never_charged_more_than_it_showed(client, session_factory, shop):
    """It asks for the price of the new items alone. Right: it orders. Not right: refused in the words it knows."""
    c = shop
    placed = await _ok(await _guest_order(client, c, L("nasi"), quote=await _guest_quote(client, c, L("nasi"))), 201)
    alone = await _guest_quote(client, c, L("teh"))
    old = {"lines": [_body(c, L("teh"))], "expected_total": alone["total"]}
    grown = await _ok(await client.post(f"/menu/{c['menu']}/orders/{placed['id']}/lines", json={**old, "key": placed["access_key"]}))
    assert (D(alone["total"]), D(grown["total"])) == (16500, 55000)
    await _promo(session_factory, c, **dict(OFF_20, value=D(5000)))
    table = await _ok(await _guest_order(client, c, L("nasi"), quote=await _guest_quote(client, c, L("nasi")), table="8"), 201)
    alone = await _guest_quote(client, c, L("teh"))
    assert (D(table["total"]), D(alone["total"])) == (33000, 11000)      # on the bill the teh would add 16.500
    old = {"lines": [_body(c, L("teh"))], "expected_total": alone["total"]}
    for path, extra in ((f"/orders/{table['id']}/lines", {"key": table["access_key"]}), ("/orders", {"table_label": "8", "order_type": "dine_in"})):
        refused = await client.post(f"/menu/{c['menu']}{path}", json={**old, **extra})
        assert refused.status_code == 409 and refused.json()["detail"] == "Harga menu baru saja berubah — periksa lagi total pesananmu sebelum mengirim"
    assert D((await _bill(client, c, table["id"]))["total"]) == 33000


async def test_a_phone_that_only_knows_the_table_learns_amounts(client, session_factory, shop):
    """Someone's nasi is on the table. The kopi takes the bill to 55.000: the nasi gets its 10% (3.500) and a free teh.
    The bill rises by 20.000 − 3.500 = 16.500 · 18.150. The other phone reads that, and not that there is a nasi."""
    c = shop
    await _promo(session_factory, c, **NASI_50)
    await _promo(session_factory, c, **TEH_50)
    where = {"table_label": "7"}
    placed = await _ok(await _confirm(client, c, L("nasi"), quote=await _ask(client, c, L("nasi"), **where), where=where), 201)
    other = await _ask(client, c, KOPI, **where)
    assert (D(other["total"]), D(other["subtotal"]), D(other["promo_total"]), other["promos"], other["bonus"]) == (18150, 20000, 3500, [], [])
    own = await _ask(client, c, KOPI, **_on(placed))
    assert (D(own["total"]), D(own["subtotal"]), D(own["promo_total"])) == (18150, 35000, 18500)
    assert own["promos"] == ["Nasi 10% min 50rb", "Nasi dapat teh min 50rb"] and _names(own["bonus"]) == [("Teh", 1)]
    # Without the right key, or once the bill is closed, a bill says nothing: the price is that of the kopi alone.
    for nowhere in ({"order_id": placed["id"], "key": "bukan-kuncinya"}, {"order_id": placed["id"]}, {"order_id": str(uuid.uuid4()), "key": placed["access_key"]}):
        alone = await _ask(client, c, KOPI, **nowhere)
        assert D(alone["total"]) == 22000 and alone["joins"] is False
    await _ok(await client.post(f"/pos/tickets/{placed['id']}/cancel", headers=_auth(c["pos"]), json={"reason": "tidak jadi"}))
    for closed in (where, _on(placed)):
        assert D((await _ask(client, c, KOPI, **closed))["total"]) == 22000


async def test_a_price_raised_while_a_round_waits_is_not_charged_through_someone_elses(client, session_factory, shop):
    """A guest confirmed nasi at 35.000 and it waits for the cashier. The owner makes it 40.000. A kopi by another phone
    adds 22.000 and a cancelled teh takes 16.500 off; the nasi stays at the price confirmed until the cashier updates it."""
    c = shop
    bill = await _open(client, c, L("teh"))                                                     # 16.500
    where = {"table_label": "7"}
    await _ok(await _confirm(client, c, L("nasi"), quote=await _ask(client, c, L("nasi"), **where), where=where), 201)
    await _price(session_factory, c, "nasi", 40000)
    quote = await _ask(client, c, KOPI, **where)
    assert D(quote["total"]) == 22000
    await _ok(await _confirm(client, c, KOPI, quote=quote, where=where), 201)
    bill = await _bill(client, c, bill["id"])
    assert D(bill["total"]) == 77000 and [(p["name"], D(p["now"])) for p in bill["price_changes"]] == [("Nasi", 40000)]
    bill = await _cancel(client, c, bill, "Teh")
    assert D(bill["total"]) == 60500 and len(bill["price_changes"]) == 1


async def test_a_free_item_that_ended_is_not_called_sold_out(client, session_factory, shop):
    """The free teh was on the screen, then the promo stops. The total is the same; the guest reads that the teh is not included."""
    c = shop
    promo = await _promo(session_factory, c, **NASI_TEH)
    shown = await _ask(client, c, L("nasi"), table_label="7")
    async def stop(s):
        await update_promo(s, await s.get(Promo, promo), is_active=False)
    await _db(session_factory, c, stop)
    refused = await _confirm(client, c, L("nasi"), quote=shown, where={"table_label": "7"})
    assert refused.status_code == 409 and refused.json()["detail"].startswith("Teh gratis sudah tidak berlaku") and "habis" not in refused.json()["detail"]
    assert await _db(session_factory, c, lambda s: _count_orders(s)) == 0


# ── 16. Every whole free portion that is there ──────────────────────────────


async def test_every_whole_portion_that_is_there_is_given():
    """By whole numbers: with `there` thousandths on the shelf, `there // portion` portions go out."""
    from app.services.free_items import Shelf

    item = uuid.uuid4()
    for portion in (1000, 2000, 500, 333):
        for times in range(1, 13):
            for there in {*range(0, portion * times + 1, portion), *(portion * k - 1 for k in range(1, times + 1)), *(portion * k + 1 for k in range(times))}:
                got = await Shelf(None, {item: D(there) / 1000}, {}, {}).room(item, D(portion * times) / 1000, portion=D(portion) / 1000)
                assert got == D(there // portion * portion) / 1000, (portion, times, there)


async def test_three_free_items_earned_and_one_left(client, session_factory, shop):
    """3 nasi 105.000 · 115.500 with one teh for free; 9 nasi and one left the same."""
    c = shop
    await _promo(session_factory, c, **NASI_TEH)
    for table, n in (("1", 3), ("2", 9)):
        await _set_stock(session_factory, c, "teh", 1)
        quote = await _ask(client, c, L("nasi", n), table_label=table)
        bill = await _open(client, c, L("nasi", n), table=table)
        for view in (quote, bill):
            assert _names(view["bonus"]) == [("Teh", 1)] and _names(view["bonus_out"]) == [("Teh", n - 1)] and D(view["total"]) == n * 38500
        await _ok(await client.post(f"/pos/tickets/{bill['id']}/cancel", headers=_auth(c["pos"]), json={"reason": "tidak jadi"}))


async def test_free_half_cups_made_from_beans(client, session_factory, shop):
    """Half a kopi is free with every nasi, 25 g of beans per kopi. 3 nasi earn 3 halves (37,5 g). With 25 g there are two."""
    c = shop
    from app.models import ItemVariant
    from app.services.catalog import set_recipe_line

    async def recipe(s):
        await set_recipe_line(s, await s.get(ItemVariant, c["standar"]), await s.get(Item, c["kacang"]), quantity=D("0.025"))
    await _db(session_factory, c, recipe)
    await _promo(session_factory, c, name="Nasi gratis setengah kopi", kind="bonus_item", item="nasi", bonus="kopi", bonus_quantity=D("0.5"))
    await _set_stock(session_factory, c, "kacang", "0.025")
    bill = await _open(client, c, L("nasi", 3))
    assert _names(bill["bonus"]) == [("Kopi", 1)] and _names(bill["bonus_out"]) == [("Kopi", D("0.5"))]


# ── 17. One at a time for the last free item ────────────────────────────────


@pytest.mark.parametrize("road", ["send", "add and send", "new table", "counter", "payment"])
async def test_whoever_gives_the_last_free_item_away_waits_its_turn(client, session_factory, shop, road):
    """One teh left. A first send has given it away and is not finished. The second waits for it, on every road that can
    give something away: let through, it would give the same teh again. The order of events is forced, not timed: the first
    finishes only once the second is seen waiting, or is done without having waited."""
    from sqlalchemy import text

    from app.services import bills
    from app.services.free_items import take_turn

    c, pos = shop, _auth(shop["pos"])
    await _promo(session_factory, c, **NASI_TEH)
    await _set_stock(session_factory, c, "teh", 1)
    first = await _open(client, c, L("nasi"), table="1", send=False)
    nasi = {"lines": [_till(c, L("nasi"))]}
    paid = {"payments": [{"method": "cash", "amount": "38500"}]}
    if road == "send":
        path = f"/pos/open-orders/{(await _open(client, c, L('nasi'), table='2', send=False))['id']}/send"
        go = lambda: client.post(path, headers=pos, json={"rev": 0})
    elif road == "add and send":
        second = await _open(client, c, KOPI, table="2")
        go = lambda: client.put(f"/pos/open-orders/{second['id']}", headers=pos, json={**nasi, "rev": second["rev"], "send": True})
    elif road == "new table":
        go = lambda: client.post("/pos/drafts", headers=pos, json={**nasi, "order_type": "dine_in", "table_label": "2", "send": True})
    elif road == "counter":
        go = lambda: client.post("/pos/orders", headers=pos, json={**nasi, **paid})
    else:
        away = await _ok(await client.post("/pos/drafts", headers=pos, json={**nasi, "order_type": "takeaway"}), 201)
        go = lambda: client.post(f"/pos/tickets/{away['id']}/settle", headers=pos, json={**paid, "rev": away["rev"]})

    async def someone_waits():
        async with session_factory() as s:
            return (await s.execute(text(
                "select count(*) from pg_locks where not granted and database = (select oid from pg_database where datname = current_database())"))).scalar_one()

    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await take_turn(s, c["bid"])
        sent = await bills.send(s, order=await s.get(Order, uuid.UUID(first["id"])), expected_rev=0, staff_id=c["sari"])
        assert [f["item_name"] for f in sent.cart["free"]] == ["Teh"]
        other = asyncio.create_task(go())
        while not other.done() and not await someone_waits():
            await asyncio.sleep(0)
        await s.commit()
    answer = await other
    assert answer.status_code in (200, 201), answer.text
    second = answer.json()
    assert _names(second["bonus_out"]) == [("Teh", 1)]
    assert second.get("bonus", []) == [] and "Teh" not in [l.get("name") or l.get("item_name") for l in second["lines"]]


# ── 18. Three more pieces that could be undone without a test noticing ──────


async def test_a_minimum_counts_from_the_very_amount(client, session_factory, shop):
    """From 50.000: at 50.000 it counts (−20.000 = 30.000 · 33.000), at 49.999 it does not (49.999 + 5.000)."""
    c = shop
    await _promo(session_factory, c, **OFF_20_50)
    assert D((await _quote(client, c, [_till(c, L("nasi")), _till(c, L("teh"))]))["total"]) == 33000
    assert D((await _quote(client, c, [_till(c, L("nasi")), _till(c, L("teh", off=1))]))["total"]) == 54999


async def test_half_a_free_portion_is_not_given(client, session_factory, shop):
    """Every nasi brings two teh. 2 nasi earn 4, three are left: one pair goes out, the third teh stays on the shelf."""
    c = shop
    await _promo(session_factory, c, **dict(NASI_TEH, bonus_quantity=D(2)))
    await _set_stock(session_factory, c, "teh", 3)
    bill = await _open(client, c, L("nasi", 2))
    assert _names(bill["bonus"]) == [("Teh", 2)] and _names(bill["bonus_out"]) == [("Teh", 2)]
    assert _slip_items((await _docs(session_factory, c, bill["id"], "bar_ticket"))[0]) == [("2", "Teh", "promo: Beli nasi gratis teh")]


async def test_what_waits_unsent_does_not_hold_on_to_a_cancelled_free_item(client, session_factory, shop):
    """2 nasi and their 2 teh went out, a third nasi waits. One nasi is cancelled: the bar hears that one teh goes too.
    The waiting nasi brings its own teh when it is sent."""
    c = shop
    await _promo(session_factory, c, **NASI_TEH)
    bill = await _open(client, c, L("nasi", 2))
    await _take_all(client, session_factory, c)
    bill = await _add(client, c, bill, L("nasi"), send=False)
    bill = await _cancel(client, c, bill, "Nasi", "1")
    teh = [("1", "Teh", "promo: Beli nasi gratis teh")]
    assert [_slip_items(d) for d in await _docs(session_factory, c, bill["id"], "bar_cancel")] == [teh]
    bill = await _send(client, c, bill["id"])
    assert [_slip_items(d) for d in await _docs(session_factory, c, bill["id"], "bar_ticket")][1:] == [teh]
    assert _names(bill["bonus"]) == [("Teh", 2)] and D(bill["total"]) == 77000
