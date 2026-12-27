"""What a bill comes to: the one calculation.

The guest's phone, the till, a table's open bill, the sale itself and a slip
typed in from paper all ask `price_bill`, so none of them can say another
price. It puts the promo engine, the voucher and `price_order` in their one
order: item discounts, item promos, the bill discount, bill promos, the
voucher, then service, tax and rounding. Writes nothing.

Which promos count for a line. A line gets the promos that were open when it
was *ordered*. An open bill therefore remembers them: each cart line carries
`promos` (the keys of the rules open at that moment) and the cart carries
`promo_rules` (what those rules said). Happy hour may end, or the owner may
change or stop the promo, and the guest still pays what they were shown; what
what is ordered later gets what is open later. A line without `promos` (a fresh
sale, or a cart from before this) is judged at the moment of pricing.

What a promo gives for free, and what if it is sold out: services/free_items.py.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Item, ItemVariant, Order
from app.services import free_items
from app.services.catalog import default_variant
from app.services.pricing import LineInput, PricedOrder, PricingConfig, price_order, pricing_config
from app.services.promos import Application, BonusLine, CartLine, PromoResult, PromoRule, apply_promos, is_open, load_rules, whole
from app.services.vouchers import VoucherQuote, check_voucher, voucher_by_code

# The customer counts out the money for the total on the screen. A promo or a
# voucher that ends in that time still counts; a screen left open longer than
# this is asked for a new total.
QUOTE_GRACE = timedelta(minutes=15)


def price_moment(priced_at: datetime | None, now: datetime | None = None) -> datetime:
    """The moment a payment is priced at: when its total was shown, if that was just now."""
    now = now or datetime.now(timezone.utc)
    if priced_at is not None and priced_at.tzinfo is None:
        priced_at = priced_at.replace(tzinfo=timezone.utc)
    return priced_at if priced_at is not None and now - QUOTE_GRACE <= priced_at <= now else now


@dataclass
class Bill:
    """`priced.lines` are the input lines in order, then the free ones a promo adds (`promo.bonus_lines`)."""

    priced: PricedOrder
    promo: PromoResult
    free: free_items.FreeItems             # what `promo.bonus_lines` leaves out: what is new, and what is sold out
    lines: list[CartLine]            # as given, every one with its `promos`
    rules: dict[str, PromoRule]      # by key: the rules those lines hold
    voucher: VoucherQuote | None
    config: PricingConfig
    at: datetime

    @property
    def total(self) -> Decimal:
        return self.priced.total


async def _list_prices(session: AsyncSession, rules) -> dict[uuid.UUID, Decimal]:
    """What the items a promo may give away cost, so the engine stays pure."""
    prices: dict[uuid.UUID, Decimal] = {}
    for rule in rules:
        for item_id in (rule.bonus_item_id, rule.item_id):
            if item_id is None or item_id in prices:
                continue
            item = await session.get(Item, item_id)
            if item is not None:
                variant = await default_variant(session, item.id)
                prices[item_id] = Decimal(variant.sell_price) if variant is not None else Decimal(item.sell_price)
    return prices


async def business_tz(session: AsyncSession, business_id: uuid.UUID) -> str:
    business = await session.get(Business, business_id)
    return business.timezone if business is not None else "Asia/Jakarta"


async def price_bill(
    session: AsyncSession,
    business_id: uuid.UUID,
    lines: list[CartLine],
    *,
    at: datetime,
    order_type: str,
    bill_discount: Decimal = Decimal(0),
    voucher_code: str | None = None,
    cart: dict | None = None,
    order_id: uuid.UUID | None = None,
    stock_taken: bool = False,
    paper: bool = False,
) -> Bill:
    """`cart` is the open bill's (`order_id`): the promo terms its lines hold and
    the free items that went out. `stock_taken`: this is the sale itself, and
    what was ordered has left the books. `paper`: the sale happened at `at` and
    is typed in later, so the promos are the ones that existed then.
    Raises PricingInvalid and VoucherInvalid."""
    config = await pricing_config(session, business_id)
    live = {r.key: r for r in await load_rules(session, as_of=at if paper else None)}
    rules = {**{k: PromoRule.from_held(v) for k, v in ((cart or {}).get("promo_rules") or {}).items()}, **live}
    tz = await business_tz(session, business_id)
    local = at.astimezone(ZoneInfo(tz))
    open_now = [r for r in live.values() if is_open(r, at, local)]
    lines = [
        line if line.promos is not None
        else replace(line, promos=frozenset(r.key for r in open_now if r.item_id in (None, line.item_id)))
        for line in lines
    ]
    rules = {k: r for k, r in rules.items() if any(k in line.promos for line in lines)}
    promo = apply_promos(lines, list(rules.values()), at_utc=at, tz=tz, bill_discount=Decimal(bill_discount or 0),
                         price_of=await _list_prices(session, rules.values()), money=config.round)
    handed = await free_items.hand_out(session, promo.bonus_lines, lines=lines, rules=rules, cart=cart, order_id=order_id,
                                 stock_taken=stock_taken, paper=paper)
    promo.bonus_lines = handed.given
    promo.applications = [a for a in promo.applications if a.bonus_index is None] + [
        Application(g.promo_id, g.promo_name, None, config.round(g.unit_price * g.quantity), bonus_quantity=g.quantity, bonus_index=i)
        for i, g in enumerate(handed.given)
    ]
    given = {g.promo_id for g in handed.given}
    promo.short = [r for r in promo.short if r.id not in given]      # a free tea on the table is not a promo that went away
    inputs = [
        LineInput(unit_price=line.unit_price, quantity=line.quantity, line_discount=line.line_discount, promo_discount=off)
        for line, off in zip(lines, promo.line_discounts)
    ] + [
        LineInput(unit_price=b.unit_price, quantity=b.quantity, promo_discount=config.round(b.unit_price * b.quantity))
        for b in promo.bonus_lines
    ]

    def priced(voucher_discount=Decimal(0)):
        return price_order(inputs, config, bill_discount=bill_discount, promo_bill_discount=promo.bill_discount,
                           voucher_discount=voucher_discount, order_type=order_type)

    voucher = None
    result = priced()
    if voucher_code:
        voucher = check_voucher(await voucher_by_code(session, voucher_code), base=result.net, at=at)
        result = priced(voucher.amount)
    return Bill(priced=result, promo=promo, free=handed, lines=lines, rules=rules, voucher=voucher, config=config, at=at)


# ── what the menu says before anything is chosen ───────────────────────────


@dataclass
class ItemPromos:
    """The item promos open right now, for the guest's menu."""

    rules: list[PromoRule]
    out: dict[str, str]              # by rule: the free item it cannot give now, by name

    def names(self, item_id: uuid.UUID) -> list[str]:
        return [r.name for r in self.rules if r.item_id == item_id and r.key not in self.out]

    def free_out(self, item_id: uuid.UUID) -> list[str]:
        return list(dict.fromkeys(self.out[r.key] for r in self.rules if r.item_id == item_id and r.key in self.out))

    def price(self, item_id: uuid.UUID, price: Decimal) -> Decimal | None:
        """What one of it costs now, only when the promo is plainly a lower price:
        "buy two" or "from Rp 50.000" is told by its name and shown in the cart."""
        plain = [
            replace(r, starts_at=None, ends_at=None, days_of_week=None, time_start=None, time_end=None) for r in self.rules
            if r.item_id == item_id and r.kind != "bonus_item" and r.buy_quantity <= 1 and r.min_spend <= 0 and r.max_per_order is None
        ]
        off = apply_promos([CartLine(item_id, Decimal(price), Decimal(1))], plain, at_utc=datetime.now(timezone.utc), tz="UTC").line_discounts[0]
        return whole(Decimal(price) - off) if off > 0 else None


async def item_promos(session: AsyncSession, business_id: uuid.UUID) -> ItemPromos:
    now = datetime.now(timezone.utc)
    local = now.astimezone(ZoneInfo(await business_tz(session, business_id)))
    rules = [r for r in await load_rules(session) if r.item_id is not None and is_open(r, now, local)]
    out = {}
    for key, item_id in (await free_items.promise(session, rules)).items():
        item = await session.get(Item, item_id)
        out[key] = item.name if item is not None else "?"
    return ItemPromos(rules, out)


# ── an open bill's cart ─────────────────────────────────────────────────────


def cart_line(line: dict) -> CartLine:
    """A stored cart line as the calculation wants it, at the price it was given."""
    return CartLine(
        item_id=uuid.UUID(line["item_id"]), unit_price=Decimal(line["unit_price"]), quantity=Decimal(line["quantity"]),
        line_discount=Decimal(line.get("line_discount") or 0),
        promos=frozenset(line["promos"]) if line.get("promos") is not None else None,
        variant_id=uuid.UUID(line["variant_id"]) if line.get("variant_id") else None,
    )


def line_money(bill: Bill, index: int) -> dict:
    """What a cart line keeps from the bill: its promos, and what came off it."""
    line, priced = bill.lines[index], bill.priced.lines[index]
    return {
        "promos": sorted(line.promos), "line_discount": str(priced.line_discount), "promo_discount": str(priced.promo_discount),
    }


async def bill_fields(session: AsyncSession, bill: Bill) -> dict:
    """What the cart keeps from the bill: the rules its lines hold, the free items, the ones that are
    sold out, and the promos the bill is too small for."""
    return {
        "promo_rules": {k: r.held() for k, r in bill.rules.items()},
        "bonus": await free_lines(session, bill, bill.free.given),
        "bonus_out": await free_lines(session, bill, bill.free.out),
        "promos_short": promos_short(bill),
    }


def promos_short(bill: Bill) -> list[dict]:
    return [{"name": r.name, "min_spend": str(r.min_spend)} for r in bill.promo.short]


async def free_lines(session: AsyncSession, bill: Bill, given: list[BonusLine]) -> list[dict]:
    """Free items written like cart lines."""
    out = []
    for b in given:
        item = await session.get(Item, b.item_id)
        variant = await default_variant(session, b.item_id)
        sizes = (await session.execute(
            select(func.count(ItemVariant.id)).where(ItemVariant.item_id == b.item_id, ItemVariant.is_active.is_(True))
        )).scalar_one()
        out.append({
            "promo": b.key, "promo_id": str(b.promo_id), "promo_name": b.promo_name,
            "item_id": str(b.item_id), "item_name": item.name if item else "?",
            "variant_name": variant.name if variant is not None and sizes > 1 else None, "modifier_names": [],
            "quantity": f"{b.quantity.normalize():f}", "unit_price": str(b.unit_price), "line_total": str(bill.config.round(b.unit_price * b.quantity)),
            "prep_station": item.prep_station if item else None, "notes": f"promo: {b.promo_name}",
        })
    return out


def apply_to_order(order: Order, bill: Bill) -> None:
    """The figures an open bill shows until it is paid."""
    p = bill.priced
    order.subtotal, order.discount_total, order.promo_total = p.subtotal, p.discount_total, p.promo_total
    order.service_charge, order.tax_total, order.rounding, order.total = p.service_charge, p.tax_total, p.rounding, p.total


# ── the tax a finished sale was charged ─────────────────────────────────────


def tax_terms(order: Order, config: PricingConfig) -> tuple[bool, Decimal]:
    """(inside the price?, rate) as this order was charged, for its receipt.
    The settings may have changed since; the order's own figures have not."""
    net = Decimal(order.subtotal) - order.discount_total - order.promo_total - order.voucher_total
    tax, service = Decimal(order.tax_total), Decimal(order.service_charge)
    if tax <= 0:
        return config.tax_inclusive, config.tax_rate
    plain = net + service + (order.delivery_fee or 0) + order.rounding
    inclusive = plain == Decimal(order.total)
    bases = [net + service, net]
    if inclusive:
        bases = [b - tax for b in bases]
    # Today's rate explains the figure to the rupiah: that is the rate.
    if any(abs(b * config.tax_rate - tax) <= 2 for b in bases):
        return inclusive, config.tax_rate
    rates = [(tax / b).quantize(Decimal("0.001")) for b in bases if b > 0]
    fits = [r for r, b in zip(rates, bases) if abs(b * r - tax) <= 2]
    # A half percent is as fine as a tax rate gets; prefer the rounder of two that fit.
    fits.sort(key=lambda r: (r * 1000 % 10 != 0, r * 1000 % 5 != 0))
    return inclusive, (fits or rates or [config.tax_rate])[0]
