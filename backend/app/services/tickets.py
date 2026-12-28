"""Open orders: unpaid carts the shop is holding (M11-T1, svc-2).

An open order is a row in `orders` with `status = 'open'` and a `cart`. Two
channels write them:

  * `source = 'menu'` — a guest's order from the QR menu (M11-T1), a *ticket*;
  * `source = 'pos'`  — a cashier's held draft (svc-2): "Americano for the
    lady in blue, she's finding her wallet", parked while the next customer
    orders.

Writing one takes nothing: no lines, no stock movement, no payment, no journal.
The cart is kept verbatim (jsonb), priced at the catalogue prices of the moment
by the one calculation the till uses (services/billing.py), with the promos each
line was ordered with and the cashier's discount on it. Vouchers, a discount on
the whole bill and points belong to the till and are applied when the order is
settled.

An open order can be edited until it is paid (`update_open_order`): the cart is
re-priced from the catalogue and its revision number goes up, under a
conditional update — two devices editing the same order cannot both win, and a
cashier cannot pay for a version of the order they have not seen.

Settling runs `create_order` against the order's own row (its `ticket=`
argument): stock, cost snapshots, payments, points and the journal are written
once, at payment, by the one code path that already does it — the status flips
to `completed` under an atomic claim so two tills cannot settle one order.
Cancelling flips it to `voided` with the reason kept in `cart`; there is nothing
to reverse because nothing was taken. Nothing is deleted.

A dine-in open order is the table's *bill* (bill-1, services/bills.py): its
lines are sent to be made in batches before anything is paid, sent lines are
locked, and a table has one open bill at a time.
"""
from __future__ import annotations

import hashlib
import secrets
import uuid
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import Integer, func, or_, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import OPEN
from app.models import Item, ItemVariant, Order, OrderLine, OrderLineModifier, Payment
from app.models.models import in_entry_order
from app.services.at_hand import held_in, with_the_catalogue
from app.services.catalog import default_variant, sizes_of
from app.services.orders import (
    TWO_PLACES,
    CreatedLine,
    CreatedOrder,
    ItemNotFound,
    OrderLineSpec,
    PaymentSpec,
    TicketNotOpen,
    VariantNotFound,
    _resolve_modifiers,
    create_order,
    require_explicit_choices,
)
from app.services import free_items
from app.services.billing import Bill, apply_to_order, bill_fields, cart_line, line_money, price_bill
from app.services.promos import BonusLine, CartLine, apply_promos
from app.services.service_numbers import number_order

MAX_OPEN_TICKETS = 50   # a public endpoint: the queue cannot grow without bound
MAX_OPEN_DRAFTS = 40    # a till holding more unpaid orders than this has a different problem
ASKED_AGAIN_WITHIN = timedelta(days=3)     # the menu page forgets a submission after some hours
MENU_ORDER_TYPES = ("dine_in", "takeaway")
MAX_BILL_LINES = 80     # a table's bill that grows past this is ordered at the counter
POS_DRAFT_ORDER_TYPES = ("dine_in", "takeaway", "pickup")


class TicketUnavailable(Exception):
    """The item is out of stock right now, or there is less of it than this order wants — say so before the
    guest waits. `short` says what there is too little of: for the till, never for the guest."""

    def __init__(self, short: free_items.Short):
        self.short, self.item_name = short, short.item


class QueueFull(Exception):
    pass


class QuoteMoved(Exception):
    """The guest was shown one total and would be asked another (svc-5)."""

    def __init__(self, now: Decimal, shown: Decimal):
        self.now, self.shown = now, shown


class TicketNotFound(Exception):
    pass


class PricesChanged(Exception):
    """The catalogue moved under an unpaid order (svc-5): a price is not what the
    customer was shown, or a product, size or option is gone. Payment waits until
    the cashier re-prices it in front of the customer."""

    def __init__(self, changes: list["PriceChange"]):
        self.changes = changes


@dataclass
class PriceChange:
    name: str
    was: Decimal | None
    now: Decimal | None     # None: no longer sold as ordered


class OrderChanged(Exception):
    """Somebody else edited, paid or cancelled this order since it was loaded.
    Carries the current status and revision so the device can reload."""

    def __init__(self, status: str, rev: int):
        self.status = status
        self.rev = rev


def ticket_code(order_id: uuid.UUID) -> str:
    """What the guest quotes at the counter: the id's tail, short enough to say."""
    return f"M-{str(order_id)[-4:].upper()}"


def is_ticket(order: Order) -> bool:
    return order.source == "menu" and order.cart is not None


def is_open_order(order: Order) -> bool:
    """A held cart of either channel — a QR ticket or a cashier's draft."""
    return order.cart is not None and order.source in ("menu", "pos")


def cart_rev(order: Order) -> int:
    return int((order.cart or {}).get("rev", 0))


async def find_by_client_ref(session: AsyncSession, business_id: uuid.UUID, client_ref: str | None) -> Order | None:
    """The order a device already created with this reference, if any (svc-2).

    Takes a transaction-scoped advisory lock on the reference first, so a
    second copy of the same submission arriving mid-flight waits for the first
    to commit and then finds its order, instead of racing it to a duplicate."""
    if not client_ref:
        return None
    await session.execute(
        text("select pg_advisory_xact_lock(hashtext(:k))"), {"k": f"order-ref:{business_id}:{client_ref}"}
    )
    return (await session.execute(
        select(Order).where(Order.client_ref == client_ref)
    )).scalar_one_or_none()


@with_the_catalogue
async def price_cart(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    lines: list[OrderLineSpec],
    order_type: str,
    check_stock: bool = True,
    parked: bool = False,
    cart: dict | None = None,
    order_id: uuid.UUID | None = None,
    at: datetime | None = None,
) -> tuple[list[dict], Bill]:
    """Validate a cart against the catalogue and price it: (cart lines, bill).

    `cart` is what the open bill (`order_id`) holds: the promo terms and the
    free items that went out. A new line gets the promos open at `at`; one that
    already has its promos keeps them. A line that was sent keeps its price and
    its choices too: a price the owner raises counts for what is ordered next.

    Every choice must be the customer's own (svc-1). Stock is only *checked*
    (an item that is out, or a dish whose ingredients are used up, is refused so
    nobody waits for nothing); it is taken at settlement. What other tables were
    sent is spoken for, except for an order that is only `parked`: that one is
    checked against the books alone, and in full when it is sent. A new line costs today's catalogue price — the server
    decides what things cost, never the device."""
    await require_explicit_choices(session, [s for s in lines if s.sent is None])
    cart_lines: list[dict] = []
    inputs: list[CartLine] = []
    shelf = None
    if check_stock:
        shelf = free_items.Shelf.of(session, held_in(session))
        if not parked:
            shelf.keep(await free_items.promised(session, but_not=order_id))
        # What the bill holds already goes first, and is not refused here.
        for line in [s.sent for s in lines if s.sent is not None] + [f for f in (cart or {}).get("free", []) if not parked]:
            await shelf.take(uuid.UUID(line["item_id"]), uuid.UUID(line["variant_id"]) if line.get("variant_id") else None, Decimal(line["quantity"]))
        before = shelf.copy()       # as the menu shows it: a dish that is there, only not next to the rest of this order
    for spec in lines:
        if spec.sent is not None:
            cart_lines.append(dict(spec.sent))
            inputs.append(cart_line(spec.sent))
            continue
        item = await session.get(Item, spec.item_id)
        if item is None:
            raise ItemNotFound()
        if spec.variant_id is not None:
            variant = await session.get(ItemVariant, spec.variant_id)
            if variant is None or variant.item_id != item.id or not variant.is_active:
                raise VariantNotFound()
        else:
            variant = await default_variant(session, item.id)
        modifiers = await _resolve_modifiers(session, item, list(spec.modifier_ids))
        quantity = Decimal(spec.quantity)
        if shelf is not None and (short := await shelf.order(item.id, variant.id if variant is not None else None, quantity)) is not None:
            raise TicketUnavailable(replace(short, some=not short.unreadable and await before.is_there(short.item_id, variant.id if variant is not None else None)))
        base = Decimal(variant.sell_price) if variant is not None else Decimal(item.sell_price)
        unit_price = (base + sum((Decimal(m.price_delta) for m in modifiers), Decimal(0))).quantize(TWO_PLACES)
        discount = Decimal(spec.line_discount or 0)
        if spec.promos is not None:      # a line the bill already holds: a lower price or quantity takes its discount along
            discount = min(discount, (unit_price * quantity).quantize(TWO_PLACES))
        inputs.append(CartLine(item_id=item.id, unit_price=unit_price, quantity=quantity, line_discount=discount, promos=spec.promos,
                               variant_id=variant.id if variant is not None else None))
        sizes = await sizes_of(session, item.id)
        cart_lines.append({
            "item_id": str(item.id), "item_name": item.name, "unit": item.unit,
            "variant_id": str(variant.id) if variant is not None else None,
            # The size is written whenever the product has sizes, the default
            # one included: "Standar" was a choice too (svc-1).
            "variant_name": variant.name if variant is not None and sizes > 1 else None,
            "modifier_ids": [str(m.id) for m in modifiers], "modifier_names": [m.name for m in modifiers],
            "modifier_prices": [str(Decimal(m.price_delta)) for m in modifiers],
            "quantity": str(quantity), "base_price": str(base), "unit_price": str(unit_price),
            "notes": (spec.notes or "").strip() or None,
            "prep_station": item.prep_station, "uid": secrets.token_hex(6),
        })
    bill = await price_bill(session, business_id, inputs, at=at or datetime.now(timezone.utc), order_type=order_type, cart=cart, order_id=order_id)
    # `line_total` is before anything comes off: the discount and the promo stand next to it.
    return [{**l, "line_total": str(bill.priced.lines[i].gross), **line_money(bill, i)} for i, l in enumerate(cart_lines)], bill


async def place_ticket(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    lines: list[OrderLineSpec],
    order_type: str = "dine_in",
    table_label: str | None = None,
    guest_name: str | None = None,
    guest_phone: str | None = None,
    note: str | None = None,
    placed_at: datetime | None = None,
    client_ref: str | None = None,
    external_ref: str | None = None,
    expected_total: Decimal | None = None,
    expected_free: dict[uuid.UUID, Decimal] | None = None,
) -> Order:
    """A guest's order: validate, estimate, write the open row."""
    if order_type not in MENU_ORDER_TYPES:
        order_type = "dine_in"
    existing = await find_by_client_ref(session, business_id, client_ref)
    if existing is not None:
        return existing
    placed_at = placed_at or datetime.now(timezone.utc)
    waiting = int((await session.execute(
        select(func.count(Order.id)).where(Order.status == OPEN, Order.source == "menu")
    )).scalar_one())
    if waiting >= MAX_OPEN_TICKETS:
        raise QueueFull()
    cart_lines, bill = await price_cart(session, business_id=business_id, lines=lines, order_type=order_type)
    check_total(bill.total, expected_total)
    await free_items.as_shown(session, bill.free.given, bill.free.out, expected_free)
    cart_lines = [{**l, "round": 1} for l in cart_lines]
    access_key = secrets.token_urlsafe(18)
    mine = guest_ref(access_key)
    cart_lines = [
        {**l, "guest_ref": mine, "guest_name": (guest_name or "").strip() or None, "round": 1}
        for l in cart_lines
    ]
    ticket = Order(
        business_id=business_id,
        staff_id=None,
        source="menu",
        order_type=order_type,
        status="open",
        table_label=table_label or None,
        guest_name=guest_name or None,
        guest_phone=guest_phone or None,
        # The guest's own key to this order (svc-5). The menu link is shared by
        # every table; the order id alone must not show a stranger's name.
        cart={"lines": cart_lines, **await bill_fields(session, bill), "note": note or None, "estimate": True, "rev": 0,
              "access_key": access_key},
        sold_at=placed_at,
        created_at=placed_at,
        client_ref=client_ref,
        external_ref=(external_ref or "").strip() or None,
    )
    apply_to_order(ticket, bill)
    await number_order(session, ticket, at=placed_at)
    session.add(ticket)
    await session.flush()
    return ticket


def guest_ref(key: str) -> str:
    """What a line records about the phone that added it: never the key itself."""
    return hashlib.sha256(key.encode()).hexdigest()[:12]


def key_ref_for(order: Order, key: str | None) -> str | None:
    """The guest_ref of `key` if it opens this order: the placing phone's key,
    or the key of a phone that joined the table's bill later (bill-2)."""
    if not key:
        return None
    cart = order.cart or {}
    keys = [cart.get("access_key")] + [g.get("key") for g in cart.get("guests", [])]
    for k in keys:
        if k and secrets.compare_digest(k.encode(), key.encode()):
            return guest_ref(k)
    return None


async def _guest_add_replay(session: AsyncSession, client_ref: str | None) -> tuple[Order, str] | None:
    """A guest's submission that was already added to a bill, found by its
    reference (the advisory lock on it is already held by find_by_client_ref)."""
    if not client_ref:
        return None
    # On a bill that is open, or was paid or cancelled these days: a phone does not ask
    # about an older one, and looking through every bill of a year takes a second.
    lately = datetime.now(timezone.utc) - ASKED_AGAIN_WITHIN
    order = (await session.execute(
        select(Order).where(or_(Order.status == OPEN, Order.sold_at >= lately),
                            Order.cart.contains({"guest_adds": [{"client_ref": client_ref}]}))
    )).scalars().first()
    if order is None:
        return None
    add = next(a for a in order.cart["guest_adds"] if a.get("client_ref") == client_ref)
    cart = order.cart
    for k in [cart.get("access_key")] + [g.get("key") for g in cart.get("guests", [])]:
        if k and guest_ref(k) == add.get("key_ref"):
            return order, k
    return None


async def find_guest_submission(session: AsyncSession, business_id: uuid.UUID, client_ref: str) -> tuple[Order, str | None] | None:
    """What a phone sent with this reference, on whichever bill it ended up,
    and the key that phone holds. A copy still being stored is waited for."""
    order = await find_by_client_ref(session, business_id, client_ref)
    if order is not None:
        return (order, (order.cart or {}).get("access_key")) if order.source == "menu" else None
    return await _guest_add_replay(session, client_ref)


async def guest_backlog(session: AsyncSession) -> int:
    """Guest submissions still waiting for the cashier: every QR ticket and
    every join or add-more on an open order that has an unsent guest line. The
    public menu cannot pile up more than MAX_OPEN_TICKETS of them, whether it
    opens new tickets or keeps adding to one table's bill."""
    return int((await session.execute(_BACKLOG)).scalar_one())


# Counted where the bills are: all the carts of a full café are a megabyte.
_BACKLOG = text("""
    select coalesce(sum(case when o.source = 'menu' and not coalesce(l.sent, false) then 1 else 0 end
                      + case when l.waiting and jsonb_typeof(o.cart->'guest_adds') = 'array' then jsonb_array_length(o.cart->'guest_adds') else 0 end), 0)
    from orders o, lateral (
        select bool_or(coalesce(x->>'sent_batch', '0') <> '0') as sent,
               bool_or(coalesce(x->>'guest_ref', '') <> '' and coalesce(x->>'sent_batch', '0') = '0') as waiting
        from jsonb_array_elements(case jsonb_typeof(o.cart->'lines') when 'array' then o.cart->'lines' else '[]' end) x
    ) l
    where o.status = 'open' and o.cart is not null
""")


@dataclass
class Round:
    """What a guest's items do to the bill they join. Every figure is the difference they make on the whole bill, so
    `total` is what it rises by (below zero when they earn it a promo worth more than they cost)."""

    lines: list[dict]            # the whole bill's cart lines with the new ones at the end
    new: list[dict]              # the new ones
    bill: Bill                   # the whole bill
    bonus: list[BonusLine]       # the free items these items bring
    bonus_out: list[BonusLine]   # and the ones that are sold out
    promos: list[str]
    subtotal: Decimal            # the new items and `bonus`
    promo_total: Decimal
    service_charge: Decimal
    tax_total: Decimal
    rounding: Decimal
    total: Decimal


def _as_it_stands(line: dict) -> OrderLineSpec:
    """A line somebody already confirmed, at the price they confirmed. Not sent yet and the menu price moved:
    `price_changes` tells the cashier, who asks that guest. Nobody else's order or cancel changes it."""
    from app.services.bills import spec_of

    return replace(spec_of(line), sent=line)


async def price_round(session: AsyncSession, *, business_id: uuid.UUID, lines: list[OrderLineSpec], order_type: str,
                      order: Order | None = None, own: bool = True) -> Round:
    """Price a guest's items together with the bill they join (`order`; None: a new one). The cart and the check at
    sending both ask here. `own` false: the phone does not hold a key to this bill, so it is told amounts, and the
    promos and free items of what it orders itself, not those of what others ordered."""
    cart = (order.cart or {}) if order is not None else {}
    before = list(cart.get("lines", []))
    priced, bill = await price_cart(session, business_id=business_id, lines=[_as_it_stands(l) for l in before] + lines,
                                    order_type=order_type, cart=cart, order_id=order.id if order is not None else None)
    new = priced[len(before):]
    ordered = {uuid.UUID(l["item_id"]) for l in new}
    theirs = {r.id for r in bill.rules.values() if own or r.item_id is None or r.item_id in ordered}

    def brought(now: list[BonusLine], stood: list[dict]) -> list[BonusLine]:
        had: dict[tuple, Decimal] = {}
        for b in map(free_items.stored, stood):
            had[free_items.of(b)] = had.get(free_items.of(b), Decimal(0)) + b.quantity
        out = []
        for b in now:
            old = min(had.get(free_items.of(b), Decimal(0)), b.quantity)
            had[free_items.of(b)] = had.get(free_items.of(b), Decimal(0)) - old
            if b.quantity > old and b.promo_id in theirs:
                out.append(replace(b, quantity=b.quantity - old))
        return out

    def by_promo(applications) -> dict[uuid.UUID, Decimal]:
        out: dict[uuid.UUID, Decimal] = {}
        for a in applications:
            if a.bonus_index is None:
                out[a.promo_id] = out.get(a.promo_id, Decimal(0)) + a.amount
        return out

    was = by_promo(apply_promos(bill.lines[:len(before)], list(bill.rules.values()), at_utc=bill.at, tz="UTC", money=bill.config.round).applications)
    more = {p for p, amount in by_promo(bill.promo.applications).items() if amount > was.get(p, 0) and p in theirs}
    bonus = brought(bill.free.given, cart.get("bonus", []))
    p = bill.priced
    old = {k: Decimal((getattr(order, k) if order is not None else 0) or 0)
           for k in ("subtotal", "discount_total", "promo_total", "service_charge", "tax_total", "rounding", "total")}
    subtotal = sum((bill.priced.lines[len(before) + i].gross for i in range(len(new))), Decimal(0))
    subtotal += sum((bill.config.round(b.unit_price * b.quantity) for b in bonus), Decimal(0))
    rises = (p.subtotal - p.discount_total - p.promo_total) - (old["subtotal"] - old["discount_total"] - old["promo_total"])
    return Round(
        lines=priced, new=new, bill=bill, bonus=bonus, bonus_out=brought(bill.free.out, cart.get("bonus_out", [])),
        promos=list(dict.fromkeys([a.promo_name for a in bill.promo.applications if a.promo_id in more] + [b.promo_name for b in bonus])),
        subtotal=subtotal, promo_total=subtotal - rises, service_charge=p.service_charge - old["service_charge"],
        tax_total=p.tax_total - old["tax_total"], rounding=p.rounding - old["rounding"], total=p.total - old["total"],
    )


async def bill_to_join(session: AsyncSession, *, order_type: str, table_label: str | None = None, order_id: uuid.UUID | None = None,
                       key: str | None = None) -> tuple[Order, bool] | None:
    """The open bill a guest's items would go on, and whether this phone holds a key to it. The same choice as at
    sending: the phone's own bill, or the one of its table. None: they are an order of their own."""
    from app.services.bills import open_bill_for_table

    if order_id is not None:
        order = await session.get(Order, order_id)
        own = order is not None and is_open_order(order) and order.status == "open" and key_ref_for(order, key) is not None
        return (order, True) if own else None
    bill = await open_bill_for_table(session, table_label) if order_type == "dine_in" else None
    return (bill, False) if bill is not None else None


def check_total(now: Decimal, shown: Decimal | None) -> None:
    """Shown one total and asked another: refused, nothing is written."""
    if shown is not None and Decimal(now) != Decimal(shown).quantize(TWO_PLACES):
        raise QuoteMoved(Decimal(now), Decimal(shown))


@with_the_catalogue
async def add_guest_lines(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    order: Order,
    lines: list[OrderLineSpec],
    key: str | None,
    guest_name: str | None = None,
    note: str | None = None,
    client_ref: str | None = None,
    expected_total: Decimal | None = None,
    expected_free: dict[uuid.UUID, Decimal] | None = None,
    now: datetime | None = None,
) -> tuple[Order, str]:
    """A guest adds to an open bill (bill-2): joining the table's bill with a
    new key (`key=None`), or adding more with the key they already hold. The
    lines are unsent: they wait for the cashier, whose *Kirim* is the
    acceptance, exactly like items the cashier typed. Nothing is made, printed
    or charged before that. What the phone showed is held against what the bill
    rises by, under its lock: another phone that was faster changes that."""
    from app.services.bills import carry_meta, lock_order

    order = await lock_order(session, order)
    if order.status != "open" or not is_open_order(order):
        raise TicketNotOpen(order.status)
    cart = dict(order.cart or {})
    existing = list(cart.get("lines", []))
    if len(existing) + len(lines) > MAX_BILL_LINES:
        raise QueueFull()
    joining = await price_round(session, business_id=business_id, lines=lines, order_type=order.order_type, order=order, own=key is not None)
    check_total(joining.total, expected_total)
    await free_items.as_shown(session, joining.bonus, joining.bonus_out, expected_free)
    moment = now or datetime.now(timezone.utc)
    joined = key is None
    key = key or secrets.token_urlsafe(18)
    ref = guest_ref(key)
    name = (guest_name or "").strip() or None
    prev_rounds = [int(l["round"]) for l in existing if l.get("round")]
    prev_batches = [int(l["sent_batch"]) for l in existing if l.get("sent_batch")]
    next_round = max(prev_rounds + prev_batches + [1]) + 1
    metas = existing + [
        {"uid": l["uid"], "guest_ref": ref, "guest_name": name, "round": next_round}
        for l in joining.new
    ]
    guests = list(cart.get("guests", []))
    if joined:
        guests.append({"key": key, "guest_name": name, "at": moment.isoformat()})
    adds = list(cart.get("guest_adds", []))
    adds.append({"client_ref": client_ref, "key_ref": ref, "at": moment.isoformat(), "lines": len(joining.new)})
    extra = (note or "").strip()
    merged_note = cart.get("note")
    if extra:
        merged_note = f"{merged_note}; {extra}"[:200] if merged_note else extra[:200]
    order.cart = {**cart, "lines": carry_meta(joining.lines, metas), **await bill_fields(session, joining.bill), "guests": guests,
                  "guest_adds": adds[-50:], "note": merged_note, "rev": int(cart.get("rev", 0)) + 1}
    apply_to_order(order, joining.bill)
    await session.flush()
    return order, key


@with_the_catalogue
async def place_or_join(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    lines: list[OrderLineSpec],
    order_type: str = "dine_in",
    table_label: str | None = None,
    guest_name: str | None = None,
    guest_phone: str | None = None,
    note: str | None = None,
    client_ref: str | None = None,
    expected_total: Decimal | None = None,
    expected_free: dict[uuid.UUID, Decimal] | None = None,
) -> tuple[Order, str | None]:
    """The QR menu's order (bill-2). A dine-in guest at a table that already
    has an open bill joins it; otherwise this is a new ticket, which becomes the
    table's bill. Serialised per table, so two phones at an empty table make
    one bill. Returns the order and the key this phone holds."""
    from app.services.bills import open_bill_for_table, table_key

    existing = await find_by_client_ref(session, business_id, client_ref)
    if existing is not None:
        return existing, (existing.cart or {}).get("access_key")
    replay = await _guest_add_replay(session, client_ref)
    if replay is not None:
        return replay
    if await guest_backlog(session) >= MAX_OPEN_TICKETS:
        raise QueueFull()
    kind = order_type if order_type in MENU_ORDER_TYPES else "dine_in"
    key = table_key(table_label)
    if kind == "dine_in" and key is not None:
        await session.execute(text("select pg_advisory_xact_lock(hashtext(:k))"), {"k": f"table:{business_id}:{key}"})
        bill = await open_bill_for_table(session, table_label)
        if bill is not None:
            return await add_guest_lines(
                session, business_id=business_id, order=bill, lines=lines, key=None, guest_name=guest_name,
                note=note, client_ref=client_ref, expected_total=expected_total, expected_free=expected_free,
            )
    ticket = await place_ticket(
        session, business_id=business_id, lines=lines, order_type=kind, table_label=table_label,
        guest_name=guest_name, guest_phone=guest_phone, note=note, client_ref=client_ref,
        expected_total=expected_total, expected_free=expected_free,
    )
    return ticket, ticket.cart.get("access_key")


async def hold_draft(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    staff_id: uuid.UUID | None,
    lines: list[OrderLineSpec],
    order_type: str = "takeaway",
    table_label: str | None = None,
    guest_name: str | None = None,
    note: str | None = None,
    client_ref: str | None = None,
    now: datetime | None = None,
    parent_order_id: uuid.UUID | None = None,
    external_ref: str | None = None,
    price_at: datetime | None = None,
) -> Order:
    """A cashier parks an unpaid order (svc-2). Same shape as a ticket, on the
    backend so a refresh, a second tablet or a crashed browser loses nothing."""
    if order_type not in POS_DRAFT_ORDER_TYPES:
        order_type = "takeaway"
    existing = await find_by_client_ref(session, business_id, client_ref)
    if existing is not None:
        return existing
    held = int((await session.execute(
        select(func.count(Order.id)).where(Order.status == OPEN, Order.source == "pos")
    )).scalar_one())
    if held >= MAX_OPEN_DRAFTS:
        raise QueueFull()
    moment = now or datetime.now(timezone.utc)
    from app.services.orders import resolve_parent

    parent = await resolve_parent(session, business_id, parent_order_id)
    from app.services.bills import ensure_table_free

    await ensure_table_free(session, business_id, order_type=order_type, table_label=table_label,
                            parent_order_id=parent.id if parent is not None else None)
    cart_lines, bill = await price_cart(session, business_id=business_id, lines=lines, order_type=order_type, at=price_at, parked=True)
    cart_lines = [{**l, "round": 1} for l in cart_lines]
    draft = Order(
        parent_order_id=parent.id if parent is not None else None,
        business_id=business_id,
        staff_id=staff_id,
        source="pos",
        order_type=order_type,
        status="open",
        table_label=(table_label or "").strip() or None,
        guest_name=(guest_name or "").strip() or None,
        cart={"lines": cart_lines, **await bill_fields(session, bill), "note": (note or "").strip() or None, "estimate": True, "rev": 0,
              "held_by": str(staff_id) if staff_id else None},
        sold_at=moment,
        created_at=moment,
        client_ref=client_ref,
        external_ref=(external_ref or "").strip() or None,
    )
    apply_to_order(draft, bill)
    await number_order(session, draft, at=moment, parent=parent)
    session.add(draft)
    await session.flush()
    return draft


async def update_open_order(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    order: Order,
    expected_rev: int,
    staff_id: uuid.UUID | None,
    lines: list[OrderLineSpec],
    order_type: str | None = None,
    table_label: str | None = None,
    guest_name: str | None = None,
    note: str | None = None,
    now: datetime | None = None,
    external_ref: str | None = None,
    line_uids: list[str | None] | None = None,
    price_at: datetime | None = None,
) -> Order:
    """Replace an unpaid order's cart (svc-2): add items, change quantities or
    options before payment. What is not sent yet is re-priced from today's
    catalogue; what is sent keeps its price.

    On a bill with sent lines (bill-1) only the *unsent* part is replaced: a
    sent line is kept as it is whether or not the device repeats it, and a
    device that repeats it with a change is refused (cancel it instead).
    `line_uids` pairs each incoming line with the uid the device knows.

    Guarded by the revision the device loaded: the UPDATE only lands when the
    row is still open *and* still at that revision, so a second tablet's edit,
    a payment or a cancellation in between is a conflict, not a silent overwrite.
    What each revision came to is appended to `cart.revisions` — the cart of an
    unpaid order is not ledger data, but who changed it and when is kept."""
    from app.services.bills import (
        SentLineLocked, carry_meta, ensure_table_free, lock_order, same_line, sent_lines, spec_of, table_key,
    )
    # The whole cart is written back below; the row lock keeps what the kitchen
    # ticks in it meanwhile (kitchen.set_line_done does not move the revision).
    order = await lock_order(session, order)
    if order.status != "open" or not is_open_order(order):
        raise TicketNotOpen(order.status)
    from app.services.orders import EmptyOrder

    allowed = MENU_ORDER_TYPES if order.source == "menu" else POS_DRAFT_ORDER_TYPES
    kind = order_type if order_type in allowed else order.order_type
    locked = sent_lines(order)
    if locked and kind != order.order_type:
        raise SentLineLocked("")
    by_uid = {l["uid"]: l for l in locked}
    known = {l.get("uid"): l for l in (order.cart or {}).get("lines", [])}
    uids = list(line_uids or [])
    uids += [None] * (len(lines) - len(uids))
    fresh_specs: list[OrderLineSpec] = []
    fresh_metas: list[dict] = []
    taken = set(by_uid)
    fresh_round = (
        max([int(l.get("round") or l.get("sent_batch") or 1) for l in locked], default=0) + 1
        if locked
        else 1
    )
    for spec, uid in zip(lines, uids):
        if uid in by_uid:
            if not same_line(by_uid[uid], spec):
                raise SentLineLocked(by_uid[uid]["item_name"])
            continue
        if not uid or uid in taken:
            uid = secrets.token_hex(6)
        taken.add(uid)
        before = known.get(uid)
        if before is not None and before["item_id"] == str(spec.item_id):
            # The same line, edited before it was sent: it keeps the promos it was
            # ordered with, and its discount when the device does not mention one.
            stored = spec_of(before)
            spec = replace(spec, promos=stored.promos,
                           line_discount=stored.line_discount if spec.line_discount is None else spec.line_discount)
        fresh_specs.append(spec)
        fresh_metas.append({"uid": uid, "round": fresh_round})
    if not locked and not fresh_specs:
        raise EmptyOrder()
    if locked:
        # What was sent is not re-checked against stock (it is on the table);
        # what is new is checked on its own.
        if fresh_specs:
            await price_cart(session, business_id=business_id, lines=fresh_specs, order_type=kind, cart=order.cart, order_id=order.id, at=price_at, parked=True)
        cart_lines, bill = await price_cart(session, business_id=business_id, lines=[spec_of(l) for l in locked] + fresh_specs,
                                            order_type=kind, check_stock=False, cart=order.cart, order_id=order.id, at=price_at)
    else:
        cart_lines, bill = await price_cart(session, business_id=business_id, lines=fresh_specs, order_type=kind, cart=order.cart,
                                            order_id=order.id, at=price_at, parked=True)
    cart_lines = carry_meta(cart_lines, locked + fresh_metas)
    new_table = table_label.strip() if table_label is not None else order.table_label
    if kind == "dine_in" and (kind != order.order_type or table_key(new_table) != table_key(order.table_label)):
        await ensure_table_free(session, business_id, order_type=kind, table_label=new_table,
                                parent_order_id=order.parent_order_id, exclude_id=order.id)
    moment = now or datetime.now(timezone.utc)
    old = dict(order.cart or {})
    revisions = list(old.get("revisions", []))
    revisions.append({"rev": int(old.get("rev", 0)), "at": moment.isoformat(), "staff_id": str(staff_id) if staff_id else None,
                      "total": str(order.total), "items": str(sum((Decimal(l["quantity"]) for l in old.get("lines", [])), Decimal(0)))})
    new_cart = {
        **old,
        "lines": cart_lines,
        **await bill_fields(session, bill),
        "note": (note if note is not None else old.get("note")) or None,
        "rev": int(expected_rev) + 1,
        "revisions": revisions[-20:],
    }
    figures = bill.priced
    values = dict(
        cart=new_cart, order_type=kind,
        subtotal=figures.subtotal, discount_total=figures.discount_total, promo_total=figures.promo_total,
        service_charge=figures.service_charge, tax_total=figures.tax_total, rounding=figures.rounding, total=figures.total,
    )
    if table_label is not None:
        values["table_label"] = table_label.strip() or None
    if guest_name is not None:
        values["guest_name"] = guest_name.strip() or None
    if external_ref is not None:
        values["external_ref"] = external_ref.strip() or None
    was_at = order.table_label
    rev_now = func.coalesce(Order.cart["rev"].astext.cast(Integer), 0)
    result = await session.execute(
        update(Order)
        .where(Order.id == order.id, Order.business_id == business_id, Order.status == OPEN, rev_now == int(expected_rev))
        .values(**values)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        await session.refresh(order)
        raise OrderChanged(order.status, cart_rev(order))
    await session.refresh(order)
    from app.services.printing import table_moved

    await table_moved(session, order, was_at, staff_id=staff_id)
    return order


async def open_tickets(session: AsyncSession) -> list[Order]:
    """The QR queue, oldest first."""
    return list((await session.execute(
        select(Order).where(Order.status == OPEN, Order.source == "menu").order_by(Order.created_at)
    )).scalars().all())


async def open_orders(session: AsyncSession) -> list[Order]:
    """Every unpaid held cart, QR and till alike, oldest first (svc-2). Sorted
    here: they are a handful, but the database guesses thousands and spends more
    on getting ready to sort them than on finding them."""
    found = (await session.execute(select(Order).where(Order.status == OPEN, Order.cart.is_not(None)))).scalars().all()
    return sorted(found, key=lambda o: (o.created_at, o.id))


async def get_ticket(session: AsyncSession, order_id: uuid.UUID) -> Order:
    ticket = await session.get(Order, order_id)
    if ticket is None or not is_ticket(ticket):
        raise TicketNotFound()
    return ticket


async def get_open_order(session: AsyncSession, order_id: uuid.UUID) -> Order:
    """A QR ticket or a till draft, in any status (the caller decides what a
    paid or cancelled one means). A plain till sale is not one."""
    order = await session.get(Order, order_id)
    if order is None or not is_open_order(order):
        raise TicketNotFound()
    return order


async def catalogue_of(session: AsyncSession, orders: list[Order]) -> list:
    """The products, sizes and options in these unpaid carts, in three questions.
    As long as the caller holds the list, `price_changes` asks none of its own."""
    from app.models import Modifier

    lines = [l for o in orders if o.status == "open" for l in (o.cart or {}).get("lines", [])]
    wanted = [
        (Item, {l["item_id"] for l in lines}),
        (ItemVariant, {l["variant_id"] for l in lines if l.get("variant_id")}),
        (Modifier, {m for l in lines for m in l.get("modifier_ids", [])}),
    ]
    return [row for model, ids in wanted if ids
            for row in (await session.execute(select(model).where(model.id.in_([uuid.UUID(i) for i in ids])))).scalars()]


async def price_changes(session: AsyncSession, order: Order) -> list[PriceChange]:
    """What today's catalogue says about the unsent part of an unpaid cart, line
    by line (svc-5): what was sent keeps the price it was sent at.
    Stock is not checked here — running out is the sale's own refusal, with its
    own message — only whether each line still exists at the price it shows."""
    from app.models import Modifier

    changes: list[PriceChange] = []
    for l in (order.cart or {}).get("lines", []):
        if l.get("sent_batch"):
            continue
        label = f"{l['item_name']} · {l['variant_name']}" if l.get("variant_name") else l["item_name"]
        was = Decimal(l["unit_price"])
        item = await session.get(Item, uuid.UUID(l["item_id"]))
        variant = await session.get(ItemVariant, uuid.UUID(l["variant_id"])) if l.get("variant_id") else None
        if item is None or (l.get("variant_id") and (variant is None or not variant.is_active)):
            changes.append(PriceChange(name=label, was=was, now=None))
            continue
        base = Decimal(variant.sell_price) if variant is not None else Decimal(item.sell_price)
        now = base
        gone = False
        for mid in l.get("modifier_ids", []):
            m = await session.get(Modifier, uuid.UUID(mid))
            if m is None or not m.is_active:
                gone = True
                break
            now += Decimal(m.price_delta)
        if gone:
            changes.append(PriceChange(name=label, was=was, now=None))
        elif now.quantize(TWO_PLACES) != was.quantize(TWO_PLACES):
            changes.append(PriceChange(name=label, was=was, now=now.quantize(TWO_PLACES)))
    return changes


def ticket_specs(ticket: Order, served: set[str] = frozenset()) -> list[OrderLineSpec]:
    """The cart as the sale path wants it — at the prices, and with the promos
    and item discounts, it was priced at. `served`: the lines the kitchen had already."""
    from app.services.bills import spec_of

    return [replace(spec_of(l), unit_price=Decimal(l["base_price"]), served=l.get("uid") in served) for l in ticket.cart["lines"]]


async def replay_created(session: AsyncSession, order: Order) -> CreatedOrder:
    """An already-paid order in the shape a fresh sale returns, for a replayed
    submission (svc-2): the device gets its receipt, nothing is written."""
    created = CreatedOrder(order=order)
    lines = (await session.execute(
        select(OrderLine, Item).join(Item, Item.id == OrderLine.item_id)
        .where(OrderLine.order_id == order.id, OrderLine.quantity > 0).order_by(*in_entry_order(OrderLine))
    )).all()
    for line, item in lines:
        mods = (await session.execute(
            select(OrderLineModifier).where(OrderLineModifier.order_line_id == line.id).order_by(*in_entry_order(OrderLineModifier))
        )).scalars().all()
        created.lines.append(CreatedLine(line=line, item_name=item.name, remaining_stock=Decimal(item.current_stock), modifiers=list(mods)))
    created.payments = list((await session.execute(
        select(Payment).where(Payment.order_id == order.id, Payment.amount > 0).order_by(*in_entry_order(Payment))
    )).scalars().all())
    return created


async def settle_ticket(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    ticket: Order,
    staff_id: uuid.UUID | None,
    payments: list[PaymentSpec],
    bill_discount: Decimal = Decimal(0),
    manager_pin: str | None = None,
    customer_id: uuid.UUID | None = None,
    voucher_code: str | None = None,
    expected_rev: int | None = None,
    client_ref: str | None = None,
    price_at: datetime | None = None,
) -> CreatedOrder:
    """The till takes payment: the ordinary sale, on the open order's own row.

    `client_ref` makes a repeated tap on "Bayar" return the first payment's
    result instead of a 409; `expected_rev` refuses to charge for a version of
    the order the cashier has not seen (svc-2).

    A bill that was sent (bill-1) sends whatever is still unsent as a last
    batch of slips first; the sale then prints only the receipt. What the
    kitchen had before this can always be paid, also when the books hold less
    of it by now; what goes out only now is refused as any other sale is.

    `price_at` is when the till showed the total. A till page from before item
    discounts and promos were kept on the bill does not send it, and works out
    its total from today's promos alone; when that is what was paid, that is
    what is charged, so an open old page can still take the money."""
    from app.services.bills import lock_order, send_remainder_before_payment, sent_lines

    ticket = await lock_order(session, ticket)
    if client_ref and ticket.status == "completed" and (ticket.cart or {}).get("paid_ref") == client_ref:
        return await replay_created(session, ticket)
    if ticket.status != "open":
        raise TicketNotOpen(ticket.status)
    if expected_rev is not None and cart_rev(ticket) != int(expected_rev):
        raise OrderChanged(ticket.status, cart_rev(ticket))
    # Server-authoritative prices (svc-5): nobody is charged a price that is no
    # longer the catalogue's, and nobody is charged a new one without seeing it.
    changes = await price_changes(session, ticket)
    if changes:
        raise PricesChanged(changes)
    if ticket.parent_order_id is not None:
        from app.services.orders import resolve_parent

        await resolve_parent(session, business_id, ticket.parent_order_id)
    served = {l["uid"] for l in sent_lines(ticket)}
    ticket = await send_remainder_before_payment(session, ticket, staff_id=staff_id, bill_discount=bill_discount)
    if client_ref:
        # `client_ref` on the row already names the submission that *created*
        # it (the guest's phone); the payment's own reference lives in the cart.
        ticket.cart = {**ticket.cart, "paid_ref": client_ref}
    specs = ticket_specs(ticket, served)
    if price_at is None:
        paid = sum((Decimal(p.amount) for p in payments), Decimal(0))

        async def comes_to(lines: list[CartLine]) -> Decimal:
            bill = await price_bill(session, business_id, lines, at=datetime.now(timezone.utc), order_type=ticket.order_type,
                                    bill_discount=bill_discount, voucher_code=voucher_code, cart=ticket.cart, order_id=ticket.id)
            return bill.total

        lines = [cart_line(l) for l in ticket.cart["lines"]]
        if paid != await comes_to(lines) and paid == await comes_to([replace(l, promos=None, line_discount=Decimal(0)) for l in lines]):
            specs = [replace(s, promos=None, line_discount=Decimal(0)) for s in specs]
    created = await create_order(
        session,
        business_id=business_id,
        staff_id=staff_id,
        lines=specs,
        payments=payments,
        order_type=ticket.order_type,
        bill_discount=bill_discount,
        manager_pin=manager_pin,
        customer_id=customer_id,
        voucher_code=voucher_code,
        ticket=ticket,
        price_at=price_at,
        watch_stock=True,
        tables_first=True,
    )
    # The guest's page keeps reading the cart: it says what was really charged.
    ticket.cart = {
        **ticket.cart,
        "lines": [{**l, **line_money(created.bill, i)} for i, l in enumerate(ticket.cart["lines"])],
        **await bill_fields(session, created.bill),
    }
    return created


async def cancel_ticket(session: AsyncSession, *, ticket: Order, reason: str | None, staff_id: uuid.UUID | None) -> Order:
    """The order will not be paid: the row stays, its status says so, the cart
    remembers why. Nothing was taken, so there is nothing to reverse — which is
    exactly what makes this different from voiding a paid sale.

    A bill with sent items (bill-1) may have food on the pass: the reason is
    required, and every station with a slip is told (or its slip withdrawn)."""
    from app.services.bills import ReasonRequired, cancel_bill_prints, lock_order, sent_lines

    ticket = await lock_order(session, ticket)
    if ticket.status != "open":
        raise TicketNotOpen(ticket.status)
    reason = (reason or "").strip() or None
    if sent_lines(ticket) and reason is None:
        raise ReasonRequired()
    ticket.status = "voided"
    ticket.cart = {
        **ticket.cart,
        "cancelled": {"reason": reason, "at": datetime.now(timezone.utc).isoformat(), "staff_id": str(staff_id) if staff_id else None},
    }
    await session.flush()
    await cancel_bill_prints(session, ticket, reason=reason, staff_id=staff_id)
    return ticket
