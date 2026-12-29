"""Order creation — the one write path for selling (roadmap M3-T3).

A sale is one order, N lines, M payments, N stock movements, all in the caller's
transaction: if anything fails — an item out of stock on the third line, payments
that do not add up — the caller rolls back and nothing was sold.

Per line the stock guard is the same atomic conditional UPDATE the one-item path
has always used (`current_stock >= qty`), so two kiosks racing for the last unit
still resolve at the database, line by line. `unit_cost_at_sale` snapshots the
item's cost at this moment so historical margin never moves.

Discounts, tax, service charge and rounding (M7-T4b) come from the pure pricing
engine in services/pricing, driven by the business's pricing_settings. A discount
needs the manager PIN when the settings say so; payments must equal the priced,
rounded total exactly; and what the sale reclassifies out of revenue is posted
from the same priced figures, so the order row and the journal cannot disagree.
"""
from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace

from sqlalchemy.ext.asyncio import AsyncSession

from sqlalchemy import Text, case, func, select
from sqlalchemy.orm.attributes import set_committed_value

from app.models import (
    Approval, Business, Item, ItemVariant, Modifier, ModifierGroup, Order, OrderLine, OrderLineModifier, Payment, RecipeLine,
    StockMovement,
)
from app.models.models import in_entry_order
from app.services import free_items
from app.services.at_hand import held_in, with_the_catalogue
from app.services.catalog import RecipeUnitMismatch, default_variant, recipe_needs, sizes_of
from app.services.customers import require_customer
from app.services.points import (
    PointsInvalid, award_points_for_order, loyalty_config, redeem_points_for_payment, reverse_points_for_order,
)
from app.services.billing import Bill, free_lines, price_bill
from app.services.pricing import pricing_config
from app.services.promos import CartLine
from app.services.vouchers import redeem as redeem_voucher, reverse_for_order as reverse_voucher
from app.services.sales import InsufficientStock, ItemNotFound
from app.services.service_numbers import number_order, service_label
from app.services.stock import HeldStock, hold_stock, movement
from app.services.units import UnitConversionMissing

TWO_PLACES = Decimal("0.01")


class VariantNotFound(Exception):
    pass


async def _active_recipe(session: AsyncSession, variant: ItemVariant) -> list[RecipeLine]:
    hand = held_in(session)
    if hand is not None and hand.has(variant.item_id):
        return hand.recipes.get(variant.id, [])
    return (
        await session.execute(
            select(RecipeLine).where(RecipeLine.variant_id == variant.id, RecipeLine.is_active.is_(True))
            .order_by(*in_entry_order(RecipeLine))
        )
    ).scalars().all()


class ModifierSelectionInvalid(Exception):
    """`code`: unknown (inactive or not this item's), required (a required
    group has nothing chosen), single (two choices in a single-select group),
    max (over the group's max_select)."""

    def __init__(self, code: str, group_name: str = ""):
        self.code = code
        self.group_name = group_name
        super().__init__(f"{code}:{group_name}")


async def _resolve_modifiers(session: AsyncSession, item: Item, modifier_ids: list[uuid.UUID], *, ask: bool = True) -> list[Modifier]:
    """Validate a line's modifier choices against the item's active groups and
    return the Modifier rows (deduplicated, in the order given). `ask=False`
    when there is nobody to ask: a free item a promo adds, or a slip typed in
    from paper. A required choice may then stay unanswered."""
    hand = held_in(session)
    groups = hand.groups.get(item.id, []) if hand is not None and hand.has(item.id) else (
        await session.execute(
            select(ModifierGroup).where(ModifierGroup.item_id == item.id, ModifierGroup.is_active.is_(True))
        )
    ).scalars().all()
    by_group_id = {g.id: g for g in groups}
    chosen: list[Modifier] = []
    seen: set[uuid.UUID] = set()
    for mid in modifier_ids or []:
        if mid in seen:
            continue
        seen.add(mid)
        m = await session.get(Modifier, mid)
        if m is None or not m.is_active or m.group_id not in by_group_id:
            raise ModifierSelectionInvalid("unknown")
        chosen.append(m)
    counts: dict[uuid.UUID, int] = {}
    for m in chosen:
        counts[m.group_id] = counts.get(m.group_id, 0) + 1
    for g in groups:
        n = counts.get(g.id, 0)
        if ask and g.is_required and n < max(1, g.min_select):
            raise ModifierSelectionInvalid("required", g.name)
        if g.selection == "single" and n > 1:
            raise ModifierSelectionInvalid("single", g.name)
        if g.max_select is not None and n > g.max_select:
            raise ModifierSelectionInvalid("max", g.name)
    return chosen


def sent_modifiers(line: dict) -> list[SimpleNamespace]:
    """The options of an item that went out, by the names and prices the guest saw on the table bill."""
    ids, names = line.get("modifier_ids", []), line.get("modifier_names", [])
    return [
        SimpleNamespace(id=uuid.UUID(i), name=n, price_delta=Decimal(p))
        for i, n, p in zip(ids, names, line.get("modifier_prices") or ["0"] * len(ids))
    ]


class ChoiceMissing(Exception):
    """A size the customer never chose (svc-1). The service layer still fills
    in the default variant for callers that have no customer to ask (the
    WhatsApp tool, the backdated paper slip, the M4 tests); the till and the
    QR menu call `require_explicit_choices` first, so a missing answer there is
    a question back to the cashier, not a silent "Standar"."""

    def __init__(self, item_name: str):
        self.item_name = item_name
        super().__init__(item_name)


async def require_explicit_choices(session: AsyncSession, lines: list["OrderLineSpec"]) -> None:
    """Refuse a line for a product with more than one active size that does
    not name one. Required modifier groups need no extra check: `_resolve_modifiers`
    never applies catalogue defaults, so an unanswered group is already refused."""
    for spec in lines:
        if spec.variant_id is not None:
            continue
        if await sizes_of(session, spec.item_id) > 1:
            item = await session.get(Item, spec.item_id)
            raise ChoiceMissing(item.name if item is not None else "")


class ParentOrderInvalid(Exception):
    """An addition must belong to a paid order of this business (svc-3).
    `code`: not_found · unpaid (add to that order instead, it is still open) ·
    reversed (voided or refunded: there is nothing to add to)."""

    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


async def resolve_parent(session: AsyncSession, business_id: uuid.UUID, parent_order_id: uuid.UUID | None) -> Order | None:
    """The paid order an addition belongs to — the family's original, even
    when the cashier opened an earlier addition to add to it."""
    if parent_order_id is None:
        return None
    parent = await session.get(Order, parent_order_id)
    if parent is None or parent.business_id != business_id:
        raise ParentOrderInvalid("not_found")
    while parent.parent_order_id is not None:
        up = await session.get(Order, parent.parent_order_id)
        if up is None:
            break
        parent = up
    if parent.status == "open":
        raise ParentOrderInvalid("unpaid")
    if parent.status != "completed":
        raise ParentOrderInvalid("reversed")
    return parent


class PaymentMismatch(Exception):
    def __init__(self, total: Decimal, paid: Decimal):
        self.total = total
        self.paid = paid
        super().__init__(f"payments {paid} do not match order total {total}")


class EmptyOrder(Exception):
    pass


class OrderTypeInvalid(Exception):
    """What the order type demands is missing (M11-T3): a delivery needs an
    address and a phone to reach the receiver."""

    def __init__(self, code: str):
        self.code = code


class TicketNotOpen(Exception):
    """The ticket was settled or cancelled already — by this till or another."""

    def __init__(self, status: str = "unknown"):
        self.status = status


class DiscountNeedsManager(Exception):
    """The settings require a manager PIN before any discount and none was given."""


@dataclass
class OrderLineSpec:
    item_id: uuid.UUID
    quantity: Decimal
    unit_price: Decimal | None = None  # None → the variant's (or item's) current sell_price
    notes: str | None = None
    variant_id: uuid.UUID | None = None  # None → the item's default variant (M4-T1)
    modifier_ids: list[uuid.UUID] = field(default_factory=list)  # "extra shot, less sugar" (M4-T2)
    line_discount: Decimal | None = Decimal(0)  # rupiah off this line (M7-T4b); gated like the bill discount. None: the device did not say
    promos: frozenset[str] | None = None  # the promos this line was ordered with (services/billing.py); None: the ones open now
    promo_id: uuid.UUID | None = None   # set by the engine on a bonus line it added (M8-T3); never from the API
    sent: dict | None = None            # the open bill's own line, once it went out: its price and choices stand
    discount_ok: dict | None = None     # the manager's yes to its discount, given when it was sent (services/bills.py)
    served: bool = False                # the kitchen had it before this payment: it is paid whatever the books hold

    @property
    def unapproved_discount(self) -> Decimal:
        return max(Decimal(self.line_discount or 0) - Decimal((self.discount_ok or {}).get("amount", 0)), Decimal(0))


@dataclass
class PaymentSpec:
    method: str
    amount: Decimal
    reference: str | None = None
    tendered: Decimal | None = None   # till-5a: cash handed over (cash only, >= amount)


@dataclass
class CreatedLine:
    line: OrderLine
    item_name: str
    remaining_stock: Decimal
    modifiers: list[OrderLineModifier] = field(default_factory=list)


@dataclass
class CreatedOrder:
    order: Order
    lines: list[CreatedLine] = field(default_factory=list)
    payments: list[Payment] = field(default_factory=list)
    bill: Bill | None = None      # what it came to; None when an already-paid order is read back
    points: tuple[int, int] | None = None     # (earned, redeemed); None when it is read back


async def _still_there(shelf: free_items.Shelf, item: Item, variant: ItemVariant | None, quantity: Decimal) -> None:
    short = await shelf.order(item.id, variant.id if variant is not None else None, quantity)
    if short is not None:
        raise InsufficientStock(short.lacks or short.item, short.left, dish=short.item if short.lacks else None, unit=short.unit)


@with_the_catalogue
async def create_order(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    staff_id: uuid.UUID | None,
    lines: list[OrderLineSpec],
    payments: list[PaymentSpec],
    order_type: str = "takeaway",
    sold_at: datetime | None = None,
    bill_discount: Decimal = Decimal(0),
    manager_pin: str | None = None,
    customer_id: uuid.UUID | None = None,
    voucher_code: str | None = None,
    ticket: Order | None = None,
    table_label: str | None = None,
    delivery_address: str | None = None,
    guest_name: str | None = None,
    guest_phone: str | None = None,
    entry_source: str = "live",
    parent_order_id: uuid.UUID | None = None,
    external_ref: str | None = None,
    price_at: datetime | None = None,
    client_ref: str | None = None,
    watch_stock: bool = False,
    tables_first: bool = False,
) -> CreatedOrder:
    """`ticket` (M11-T1): an open e-menu row to fulfil. The sale is written on
    that row — its status flips open → completed under an atomic claim, so two
    tills cannot settle one ticket — and everything else is exactly a sale.

    `price_at`: when the customer was shown the total (billing.price_moment);
    promos and vouchers are judged at that moment, everything else at `sold_at`.
    No payments at all is right only for a bill that comes to nothing.

    `client_ref` names a new order (tickets have their own); `watch_stock` warns
    the owner of what runs low by this sale. `tables_first`: what other tables
    were already sent is not sold a second time (the till; free_items.Shelf).

    What was `served` is always paid. The books give what they still hold, never
    less than nothing is left; it costs what its whole recipe costs, and the
    owner reads what was missing (services/short_served.py).

    The order of things is part of it: 1. look up, 2. hold the stock, always in
    the same order, 3. write, 4. the journal. Every other sale of the same dish
    waits from 2 to the end, every other sale of the café from 4."""
    if not lines:
        raise EmptyOrder()
    sold_at = sold_at or datetime.now(timezone.utc)
    price_at = price_at or sold_at
    from_paper = entry_source == "manual_backdated"
    if ticket is not None:
        from sqlalchemy import text as _text

        claimed = await session.execute(
            _text("update orders set status = 'completed' where id = :id and business_id = :bid and status = 'open'"),
            {"id": ticket.id, "bid": business_id},
        )
        if claimed.rowcount != 1:
            raise TicketNotOpen(ticket.status)
    # The cashier's open till, if any (M7-T1) — but a backdated sale never
    # passed through one (M15-T10). Stamping it with whatever shift happens to
    # be open now would inflate today's expected cash by money that was taken
    # two days ago and is not in the drawer, so the cashier's count comes up
    # short by exactly the amount somebody typed in to be helpful. Only cash
    # that was taken during the shift that is still open lies in that drawer
    # (siap-batal-2); one that was counted already stays as it was counted.
    if from_paper:
        drawer = await shift_at(session, staff_id, sold_at) if any(p.method == "cash" for p in payments) else None
        shift_id = await still_open(session, drawer.id) if drawer is not None else None
    else:
        shift_id = await open_shift_id(session, staff_id)
    # An addition to a paid order (svc-3): checked before any stock moves. The
    # parent is only read — its lines, payments and kitchen progress stay as
    # they are; this sale is its own receipt.
    parent = await resolve_parent(session, business_id, parent_order_id)
    customer = await require_customer(session, customer_id)  # must be this business's, and active (M8-T1)

    # Routing by order type (M11-T3): what the type demands is checked before
    # any stock moves. A ticket brings its own table and guest.
    if ticket is not None:
        table_label = table_label or ticket.table_label
        delivery_address = delivery_address or ticket.delivery_address
        guest_name = guest_name or ticket.guest_name
        guest_phone = guest_phone or ticket.guest_phone
    table_label = (table_label or "").strip() or None
    delivery_address = (delivery_address or "").strip() or None
    guest_name = (guest_name or "").strip() or None
    guest_phone = (guest_phone or "").strip() or None
    if order_type == "delivery":
        if delivery_address is None:
            raise OrderTypeInvalid("address")
        if guest_phone is None and not (customer is not None and (customer.phone or "").strip()):
            raise OrderTypeInvalid("phone")

    # 0. The discount gate (M7-T4b): when the settings say so, nobody discounts
    #    anything without the manager's PIN — checked before any stock moves.
    #    A discount the manager approved when it was sent is not asked again.
    config = await pricing_config(session, business_id)
    bill_discount = Decimal(bill_discount or 0)
    discount_approver: Staff | None = None
    if bill_discount > 0 or any(l.unapproved_discount > 0 for l in lines):
        if config.discount_requires_pin:
            if not manager_pin:
                raise DiscountNeedsManager()
            # Held until the order exists, then written to the audit trail below.
            discount_approver = await verify_manager_pin(
                session, manager_pin, business_id=business_id, acting_staff_id=staff_id
            )

    # 1. Price every line and take its stock, atomically, before any row exists.
    #    Price and cost come from the variant (explicit, else the item's default);
    #    stock is the parent item's until recipes arrive (M4-T4).
    missing: dict[uuid.UUID, Decimal] = {}     # what was served and is not on the books
    priced: list[tuple] = []  # (spec, item, variant, modifiers, price, cost, remaining, takes)
    # The cart is priced in two passes: the cashier's lines, then — once the
    # promo engine has seen them — any bonus lines a promo adds (M8-T3), which
    # take stock and cost exactly like a paid line.
    queue: list[OrderLineSpec] = list(lines)
    bill: Bill | None = None
    hand = held_in(session)
    await hand.books(session)
    pace = {}
    if watch_stock:
        from app.services.velocity import check_low_stock_after, pace_before

        pace = await pace_before(session, business_id, hand.from_the_shelf())
    held = await HeldStock.of(session, hand.items)
    await hand.after_waiting(session, {l.variant_id for l in lines if l.sent is None})
    shelf = None
    if tables_first:
        # Read while the items are held: a send that was a moment faster is in it.
        shelf = free_items.Shelf.of(session, hand, held.left)
        shelf.keep(await free_items.promised(session, but_not=ticket.id if ticket is not None else None))
        for item_id, size, quantity in [(l.item_id, l.variant_id, l.quantity) for l in lines if l.served] + [
            (uuid.UUID(f["item_id"]), None, f["quantity"]) for f in ((ticket.cart or {}) if ticket is not None else {}).get("free", [])
        ]:
            await shelf.take(item_id, size, Decimal(quantity))
    while queue:
        spec = queue.pop(0)
        item = await session.get(Item, spec.item_id)
        if item is None:
            raise ItemNotFound()
        if spec.variant_id is not None:
            variant = await session.get(ItemVariant, spec.variant_id)
            # What went out keeps its size and options, also when they left the menu since.
            if variant is None or variant.item_id != item.id or not (variant.is_active or spec.sent):
                raise VariantNotFound()
        else:
            variant = await default_variant(session, item.id)
        if spec.sent is not None:
            modifiers = sent_modifiers(spec.sent)
        else:
            modifiers = await _resolve_modifiers(session, item, spec.modifier_ids, ask=spec.promo_id is None and not from_paper)
        quantity = Decimal(spec.quantity)
        # Stock: a variant with a recipe is made to order — its components are
        # consumed (converted into each component's unit, guarded per component)
        # and the sold item's own stock is left alone. Otherwise the item itself
        # is decremented, as before. `takes` = [(item, qty in its unit, its unit cost)].
        # A free item never stops a sale: it takes what the books still hold. Nor
        # does what was served. On an open bill a free item that is not there any
        # more was served too: a new one is only given when it is there.
        free = spec.promo_id is not None
        served = spec.served or (free and ticket is not None)
        given = free or served
        takes: list[tuple[Item, Decimal, Decimal]] = []
        recipe = await _active_recipe(session, variant) if variant is not None else []
        list_price = Decimal(variant.sell_price) if variant is not None else Decimal(item.sell_price)
        cost = Decimal(variant.cost_price) if variant is not None else Decimal(item.cost_price)
        if recipe:
            try:
                needs = await recipe_needs(session, recipe, quantity)
            except (RecipeUnitMismatch, UnitConversionMissing):
                if not given:
                    raise
                needs = []
            if shelf is not None and not given:
                await _still_there(shelf, item, variant, quantity)
            used = Decimal(0)
            for component, needed in needs:
                taken = needed
                if given:
                    taken, left = await held.take_what_is_there(component.id, needed)
                else:
                    left = await held.take(component.id, needed)
                    if left is None:
                        raise InsufficientStock(component.name, component.current_stock, dish=item.name, unit=component.unit)
                set_committed_value(component, "current_stock", left)      # `held` writes it, not the session item by item
                takes.append((component, taken, Decimal(component.cost_price)))
                if served and taken < needed:
                    missing[component.id] = missing.get(component.id, Decimal(0)) + needed - taken
                used += Decimal(component.cost_price) * (needed if served else taken)
            remaining = Decimal(item.current_stock)
            if takes or free:
                # Made to order: cost of goods is what the recipe consumed at the
                # components' current moving-average costs (M4-T5), per unit sold.
                cost = (used / quantity).quantize(TWO_PLACES)
        elif given:
            taken, remaining = await held.take_what_is_there(item.id, quantity)
            takes.append((item, taken, cost))
            if served and taken < quantity:
                missing[item.id] = missing.get(item.id, Decimal(0)) + quantity - taken
            elif not served:
                cost = (cost * taken / quantity).quantize(TWO_PLACES)
        else:
            if shelf is not None:
                await _still_there(shelf, item, variant, quantity)
            remaining = await held.take(item.id, quantity)
            if remaining is None:
                raise InsufficientStock(item.name, item.current_stock, unit=item.unit)
            takes.append((item, quantity, cost))
        base = Decimal(spec.unit_price) if spec.unit_price is not None else list_price
        # The line's unit price is all-in: base (variant) plus every chosen modifier.
        price = (base + sum((Decimal(m.price_delta) for m in modifiers), Decimal(0))).quantize(TWO_PLACES)
        if spec.sent is not None:
            price = Decimal(spec.sent["unit_price"])
        priced.append((spec, item, variant, modifiers, price, cost, Decimal(remaining), takes))
        if not queue and bill is None:
            # 2. Price the bill (M7-T4b): discounts, promos, voucher, tax,
            #    service, rounding — `price_bill`, the one the guest's phone and
            #    the kiosk quote from. PricingInvalid (a discount bigger than its
            #    line or the bill) and VoucherInvalid propagate: no row has been
            #    written yet and the stock decrements roll back with the caller.
            #    A voucher's use is taken after the order row exists, with the
            #    atomic guard — a refused use rolls the whole sale back.
            await held.write()       # the free items' shelf is read from the books
            bill = await price_bill(
                session, business_id,
                [CartLine(item_id=p[1].id, unit_price=p[4], quantity=Decimal(p[0].quantity),
                          line_discount=Decimal(p[0].line_discount or 0), promos=p[0].promos,
                          variant_id=p[2].id if p[2] is not None else None) for p in priced],
                at=price_at, order_type=order_type, bill_discount=bill_discount, voucher_code=voucher_code,
                cart=ticket.cart if ticket is not None else None, order_id=ticket.id if ticket is not None else None,
                stock_taken=True, paper=from_paper,
            )
            queue.extend(
                OrderLineSpec(item_id=b.item_id, quantity=b.quantity, unit_price=b.unit_price, promo_id=b.promo_id,
                              notes=f"promo: {b.promo_name}")
                for b in bill.promo.bonus_lines
            )

    await held.write()
    n_cart = len(lines)
    figures = bill.priced
    subtotal, total = figures.subtotal, figures.total

    # Payments must cover the total exactly — a till does not close on a guess.
    paid = sum((Decimal(p.amount) for p in payments), Decimal(0)).quantize(TWO_PLACES)
    if paid != total:
        raise PaymentMismatch(total, paid)

    # 3. Write the order, its lines, payments and ledger rows. A ticket's own
    #    row becomes the sale: the estimate it carried gives way to the figures
    #    the till actually charged, and the moment of sale is now.
    if ticket is not None:
        order = ticket
        order.shift_id, order.staff_id, order.order_type = shift_id, staff_id, order_type
        order.status = "completed"
        order.customer_id = customer.id if customer is not None else None
        order.subtotal, order.discount_total = subtotal, figures.discount_total
        order.promo_total, order.voucher_total = figures.promo_total, figures.voucher_total
        order.tax_total, order.service_charge, order.rounding = figures.tax_total, figures.service_charge, figures.rounding
        order.total, order.sold_at = total, sold_at
        order.delivery_fee = figures.delivery_fee
        order.table_label, order.delivery_address = table_label, delivery_address
        order.guest_name, order.guest_phone = guest_name, guest_phone
        order.entry_source = entry_source
        if external_ref is not None:
            order.external_ref = (external_ref or "").strip() or None
        # A held or QR order was numbered when it was first saved; one from
        # before daily numbers existed gets its number now (prt-1).
        await number_order(session, order, at=order.created_at, parent=parent)
    else:
        order = Order(
            id=uuid.uuid4(),
            client_ref=client_ref,
            shift_id=shift_id,
            business_id=business_id,
            staff_id=staff_id,
            order_type=order_type,
            status="completed",
            customer_id=customer.id if customer is not None else None,
            subtotal=subtotal,
            discount_total=figures.discount_total,
            promo_total=figures.promo_total,
            voucher_total=figures.voucher_total,
            tax_total=figures.tax_total,
            service_charge=figures.service_charge,
            rounding=figures.rounding,
            total=total,
            sold_at=sold_at,
            delivery_fee=figures.delivery_fee,
            table_label=table_label,
            delivery_address=delivery_address,
            guest_name=guest_name,
            guest_phone=guest_phone,
            entry_source=entry_source,
            parent_order_id=parent.id if parent is not None else None,
            external_ref=(external_ref or "").strip() or None,
        )
        # The daily service number (prt-1): allocated in this transaction, so a
        # sale that fails takes its number back with it and one that commits
        # keeps it for good. A backdated slip is numbered on its own day.
        await number_order(session, order, at=sold_at, parent=parent)
        session.add(order)
    if bill.free.out:
        # The sale itself says which free item was sold out, not only the screen of that moment.
        order.cart = {**(order.cart or {}), "bonus_out": await free_lines(session, bill, bill.free.out)}
    await session.flush()

    # Who said yes to which part of the discount: at the send, or just now.
    approvals: list[tuple[Staff, uuid.UUID | None, Decimal]] = []
    earlier: dict[tuple[str, str | None], Decimal] = {}
    for spec, pl in zip(lines, figures.lines):
        amount = min(pl.line_discount, Decimal((spec.discount_ok or {}).get("amount", 0)))
        if amount > 0:
            key = (spec.discount_ok["by"], spec.discount_ok.get("asked_by"))
            earlier[key] = earlier.get(key, Decimal(0)) + amount
    for (by, asked_by), amount in earlier.items():
        approvals.append((await session.get(Staff, uuid.UUID(by)), uuid.UUID(asked_by) if asked_by else None, amount))
    if discount_approver is not None:
        approvals.append((discount_approver, staff_id, figures.discount_total - sum(earlier.values(), Decimal(0))))
    for approver, asked_by, amount in approvals:
        if amount <= 0:
            continue
        biz = await session.get(Business, business_id)
        is_en = biz is not None and getattr(biz, "language_preference", "id") == "en"
        discount_note = (
            f"manual discount on sale #{str(order.id)[-8:].upper()}"
            if is_en else f"diskon manual pada penjualan #{str(order.id)[-8:].upper()}"
        )
        await record_approval(
            session, business_id, action="discount", approver=approver,
            requested_by=asked_by, order_id=order.id, amount=amount,
            note=discount_note, created_at=sold_at,
        )

    # The rows name each other here, so that they can go to the database together:
    # the lines, then everything that hangs on them.
    created = CreatedOrder(order=order, bill=bill)
    hanging: list = []
    took: dict[uuid.UUID, Decimal] = {}
    for (spec, item, variant, modifiers, price, cost, remaining, takes), pl in zip(priced, figures.lines):
        line = OrderLine(
            id=uuid.uuid4(),
            business_id=business_id,
            order_id=order.id,
            item_id=item.id,
            variant_id=variant.id if variant is not None else None,
            quantity=Decimal(spec.quantity),
            unit_price=price,
            line_discount=pl.line_discount,
            line_total=pl.line_total,
            unit_cost_at_sale=cost,
            notes=spec.notes,
            prep_station=item.prep_station,   # snapshot (prt-2): where it was made, then
        )
        cooked = hand.made_to_order(item.id)       # then its own stock lost only what `takes` says
        if not cooked:
            took[item.id] = took.get(item.id, Decimal(0)) + line.quantity
        # One ledger row per thing that left the books: the item, or every component of its recipe at its own cost.
        for taken_item, taken, unit_cost in takes:
            if taken > 0:
                if cooked or taken_item.id != item.id:
                    took[taken_item.id] = took.get(taken_item.id, Decimal(0)) + taken
                hanging.append(movement(
                    business_id=business_id, item_id=taken_item.id, qty_delta=-taken,
                    reason="sale", source_type="sale", source_id=line.id,
                    unit_cost=unit_cost, staff_id=staff_id, created_at=sold_at,
                ))
        # Snapshot the chosen modifiers: the receipt and old margins must not
        # change when the catalogue is edited later.
        snapshots = [
            OrderLineModifier(
                id=uuid.uuid4(), business_id=business_id, order_line_id=line.id, modifier_id=m.id,
                name=m.name, price_delta=Decimal(m.price_delta),
            )
            for m in modifiers
        ]
        hanging += snapshots
        created.lines.append(CreatedLine(line=line, item_name=item.name, remaining_stock=remaining, modifiers=snapshots))
    session.add_all([cl.line for cl in created.lines])
    await session.flush()

    if bill.voucher is not None:
        await redeem_voucher(
            session, business_id, bill.voucher.voucher, order_id=order.id, amount=bill.voucher.amount, at=price_at,
            customer_id=customer.id if customer is not None else None,
        )

    # What each promo gave, by line (M8-T3): the receipt, the reversal and the
    # campaign report read these rows.
    from app.models import PromoApplication

    for app_ in bill.promo.applications:
        line_row = None
        if app_.bonus_index is not None:
            line_row = created.lines[n_cart + app_.bonus_index].line
        elif app_.line_index is not None:
            line_row = created.lines[app_.line_index].line
        hanging.append(PromoApplication(
            id=uuid.uuid4(), business_id=business_id, order_id=order.id, promo_id=app_.promo_id,
            order_line_id=line_row.id if line_row is not None else None, amount=app_.amount,
            bonus_quantity=app_.bonus_quantity,
        ))

    for p in payments:
        payment = Payment(
            id=uuid.uuid4(),
            business_id=business_id,
            order_id=order.id,
            shift_id=shift_id,
            method=p.method,
            amount=Decimal(p.amount).quantize(TWO_PLACES),
            reference=p.reference,
            tendered=Decimal(p.tendered).quantize(TWO_PLACES) if p.tendered is not None and p.method == "cash" else None,
        )
        created.payments.append(payment)
    session.add_all(hanging + created.payments)
    # Paper (prt-3): the receipt and the preparation slips are owed from the
    # moment the money is in, so they are written in this same transaction. A
    # printer that is off, jammed or unreachable cannot roll the sale back.
    from app.services.printing import enqueue_for_paid_order

    await enqueue_for_paid_order(session, order, staff_id=staff_id, created=created, customer=customer)
    await session.flush()

    # 3b. Points (M8-T2). Paying with points spends them now, guarded — if the
    #     balance does not cover it the whole sale rolls back, stock included.
    loyalty = await loyalty_config(session, business_id)
    paid_in_points = sum((Decimal(p.amount) for p in payments if p.method == "points"), Decimal(0)).quantize(TWO_PLACES)
    spent = None
    if paid_in_points > 0:
        spent = await redeem_points_for_payment(
            session, business_id, customer, order.id, rupiah=paid_in_points, staff_id=staff_id,
            created_at=sold_at, config=loyalty,
        )

    # Earn on what was paid with money, never on the part paid with points.
    journal: list = []
    earned = None
    if customer is not None and loyalty.is_active:
        earned = await award_points_for_order(
            session, business_id, customer, order.id, eligible_amount=total - paid_in_points,
            staff_id=staff_id, created_at=sold_at, config=loyalty, journal=journal,
        )
    created.points = (earned.points_delta if earned is not None else 0, -spent.points_delta if spent is not None else 0)
    if watch_stock:
        await check_low_stock_after(session, business_id, pace, held.before, took)
    if missing:
        from app.services.short_served import tell_the_owner

        await tell_the_owner(session, order, [(held.items[i], n) for i, n in missing.items()])

    # 4. The books, in this same transaction (M6-T4): money in per method,
    #    reclassifications, and cost of goods. If this fails, the sale fails.
    from app.services.posting import post_all

    components: dict[str, Decimal] = {}
    for p in payments:
        key = f"payment:{p.method}"
        components[key] = components.get(key, Decimal(0)) + Decimal(p.amount)
    components.update(figures.fiscal_components())   # discount, tax, service charge ex-tax, rounding up/down
    components["cogs"] = sum(
        ((Decimal(cl.line.unit_cost_at_sale or 0) * Decimal(cl.line.quantity)) for cl in created.lines), Decimal(0)
    ).quantize(TWO_PLACES)
    sold = ("OrderCompleted", components, dict(
        source_type="order", source_id=order.id, memo=f"penjualan #{str(order.id)[-8:].upper()}", posted_at=sold_at, created_by=staff_id))
    await post_all(session, business_id, [sold, *journal])
    return created


# ── Reversals (roadmap M3-T4) ───────────────────────────────────────────────
#
# A void (wrong order, never handed over) and a refund (customer brought it
# back) both write REVERSING rows: a negative-quantity line per original line,
# a negative payment per original payment, and a positive stock movement per
# line. The original rows are never touched; the order's `status` is the only
# field that changes, and it is a state transition the enum exists for. In the
# `sales` view the reversal nets the original to zero, which is the accounting
# effect readers should see.

from app.core.security import verify_pin  # noqa: E402
from app.models import Staff  # noqa: E402
from app.services import pin_guard  # noqa: E402
from app.services.shifts import open_shift_id, shift_at, still_open


class OrderNotFound(Exception):
    pass


class OrderNotReversible(Exception):
    def __init__(self, status: str):
        self.status = status
        super().__init__(f"order is {status}")


class ManagerPinRejected(Exception):
    pass


async def _taken_by(session: AsyncSession, order: Order, line_ids: list[uuid.UUID]) -> list[StockMovement]:
    """What a sale took off the books. The ledger is found by item and time, not by
    sale: asked only by sale, the database reads a year of it for every line."""
    of_the_sale = select(StockMovement).where(
        StockMovement.source_type == "sale", StockMovement.source_id.in_(line_ids), StockMovement.reason == "sale",
    )
    day = timedelta(days=1)
    found = (await session.execute(of_the_sale.where(
        StockMovement.item_id.in_(select(Item.id)), StockMovement.created_at.between(order.sold_at - day, order.sold_at + day),
    ))).scalars().all()
    return list(found or (await session.execute(of_the_sale)).scalars().all())


APPROVER_ROLES = ("owner", "manager")


class ManagerPinThrottled(Exception):
    """Too many wrong manager PINs from this till (M15-T12). Carries the
    cooldown so the HTTP layer can say how long to wait."""

    def __init__(self, cooldown):
        self.cooldown = cooldown
        super().__init__(str(cooldown.until))


async def verify_manager_pin(
    session: AsyncSession, pin: str, *, business_id: uuid.UUID, acting_staff_id: uuid.UUID | None = None
) -> Staff:
    """Who may authorise an override: any **active** owner or manager of the
    pinned business (M15-T7). Before M15-T7 only the owner could, which meant a
    cashier with a mistake and no owner on site had no legitimate way to fix it.

    A plain `staff` PIN is rejected, and so is a deactivated approver's — the
    role is checked on the row, not on the token, so revoking access is one
    flag and takes effect on the next authorisation.

    Throttled since M15-T12, counted against whoever is *asking* rather than
    against the approver, because on a failure there is no way to know which
    approver was meant. `business_id` is required rather than optional: this is
    the gate on voids, refunds and discounts, and a signature that lets a caller
    quietly opt out of the guard is a guard that will eventually be opted out
    of."""
    subject = f"asked_by:{acting_staff_id or 'unknown'}"
    cooling = await pin_guard.check(session, business_id, "manager_pin", subject, path="verify_manager_pin")
    if cooling is not None:
        raise ManagerPinThrottled(cooling)

    candidates = (
        await session.execute(
            select(Staff).where(Staff.role.in_(APPROVER_ROLES), Staff.is_active.is_(True))
        )
    ).scalars().all()
    for approver in candidates:
        if await asyncio.to_thread(verify_pin, pin, approver.pin_hash):
            await pin_guard.clear(session, business_id, "manager_pin", subject)
            return approver

    earned = await pin_guard.record_failure(
        business_id, "manager_pin", subject, path="verify_manager_pin"
    )
    if earned is not None:
        raise ManagerPinThrottled(earned)
    raise ManagerPinRejected()


async def record_approval(
    session: AsyncSession, business_id: uuid.UUID, *, action: str, approver: Staff,
    requested_by: uuid.UUID | None, order_id: uuid.UUID | None = None,
    amount: Decimal | None = None, note: str | None = None,
    created_at: datetime | None = None,
) -> Approval:
    """The audit trail an override leaves behind (M15-T7). Append-only, and
    `approver_role` is a snapshot: a cashier promoted to manager next month
    must not change what last month's trail says about who could approve."""
    row = Approval(
        business_id=business_id, order_id=order_id, action=action,
        approved_by=approver.id, approver_role=approver.role, requested_by=requested_by,
        amount=(Decimal(amount).quantize(TWO_PLACES) if amount is not None else None),
        note=note,
    )
    if created_at is not None:
        row.created_at = created_at
    session.add(row)
    await session.flush()
    return row


@dataclass
class Reversal:
    order: Order
    reversing_lines: list[OrderLine]
    reversing_payments: list[Payment]
    restocked: dict[uuid.UUID, Decimal]  # item_id -> stock after restock


async def _reverse(
    session: AsyncSession,
    *,
    business_id: uuid.UUID,
    order_id: uuid.UUID,
    staff_id: uuid.UUID | None,
    manager: Staff,
    kind: str,            # "void" | "refund"
    restock: bool,
    note: str | None,
) -> Reversal:
    # Held until the end: the same sale is never given back twice.
    order = await session.get(Order, order_id, with_for_update=True, populate_existing=True)
    if order is None or order.business_id != business_id:
        raise OrderNotFound()
    if order.status != "completed":
        raise OrderNotReversible(order.status)

    originals = (
        await session.execute(
            select(OrderLine).where(OrderLine.order_id == order_id, OrderLine.quantity > 0).order_by(*in_entry_order(OrderLine))
        )
    ).scalars().all()
    payments = (await session.execute(select(Payment).where(Payment.order_id == order_id))).scalars().all()

    line_ids = [l.id for l in originals]
    chosen: dict[uuid.UUID, list[OrderLineModifier]] = {}
    for snap in (await session.execute(
        select(OrderLineModifier).where(OrderLineModifier.order_line_id.in_(line_ids)).order_by(*in_entry_order(OrderLineModifier))
    )).scalars():
        chosen.setdefault(snap.order_line_id, []).append(snap)
    taken: dict[uuid.UUID, list[StockMovement]] = {}
    if restock:
        for m in await _taken_by(session, order, line_ids):
            taken.setdefault(m.source_id, []).append(m)
        held = await hold_stock(session, [l.item_id for l in originals])

    now = datetime.now(timezone.utc)
    reason = "sale_void" if kind == "void" else "refund"
    biz = await session.get(Business, business_id)
    is_en = biz is not None and getattr(biz, "language_preference", "id") == "en"
    tag = f"{kind} {'by' if is_en else 'oleh'} {manager.name}" + (f": {note}" if note else "")
    reversal = Reversal(order=order, reversing_lines=[], reversing_payments=[], restocked={})

    hanging: list = []
    for line in originals:
        reversing = OrderLine(
            id=uuid.uuid4(),
            business_id=business_id,
            order_id=order_id,
            item_id=line.item_id,
            variant_id=line.variant_id,
            quantity=-line.quantity,
            unit_price=line.unit_price,
            line_discount=-line.line_discount,
            line_total=-line.line_total,
            unit_cost_at_sale=line.unit_cost_at_sale,
            notes=tag,
        )
        reversal.reversing_lines.append(reversing)
        # The reversing line itemises the same modifiers (the receipt of a void
        # shows what was undone).
        hanging += [
            OrderLineModifier(
                id=uuid.uuid4(), business_id=business_id, order_line_id=reversing.id, modifier_id=snap.modifier_id,
                name=snap.name, price_delta=snap.price_delta,
            )
            for snap in chosen.get(line.id, [])
        ]
        # Put back exactly what the sale took: the item itself, or — for a
        # made-to-order variant — every component the recipe consumed.
        for m in taken.get(line.id, []):
            back = -Decimal(m.qty_delta)
            reversal.restocked[m.item_id] = await held.put_back(m.item_id, back)
            hanging.append(movement(
                business_id=business_id, item_id=m.item_id, qty_delta=back, reason=reason,
                source_type="sale", source_id=reversing.id, unit_cost=m.unit_cost, staff_id=staff_id, created_at=now,
            ))
    session.add_all(reversal.reversing_lines)
    await session.flush()
    session.add_all(hanging)
    if reversal.restocked:
        await held.write()

    shift_id = await open_shift_id(session, staff_id)  # the refund leaves the acting cashier's till (M7-T1)
    if order.entry_source == "manual_backdated":
        # Typed in from paper. Cancelled: it never happened, so its cash comes off the drawer it was counted
        # into and no other. Paid back by somebody without a drawer (the owner): out of that same one.
        paper_drawer = await still_open(session, next((p.shift_id for p in payments if p.amount > 0), None))
        shift_id = paper_drawer if kind == "void" else shift_id or paper_drawer
    for p in payments:
        if p.amount <= 0:
            continue
        reversing_payment = Payment(
            id=uuid.uuid4(),
            business_id=business_id,
            order_id=order_id,
            shift_id=shift_id,
            method=p.method,
            amount=-p.amount,
            reference=f"{kind}:{p.id}",
            created_at=now,
        )
        session.add(reversing_payment)
        reversal.reversing_payments.append(reversing_payment)

    order.status = "voided" if kind == "void" else "refunded"
    await session.flush()
    if reversal.restocked:
        # Stock came in: the warnings it answers are over (as in record_movement).
        # Only now: a cancelled sale has used nothing.
        from app.services.velocity import close_what_is_over

        await close_what_is_over(session, [held.items[i] for i in reversal.restocked], now, restocked=True)
    # A slip may already be in the chef's hand (prt-3): withdraw what nothing
    # has printed yet, and send a BATAL notice for what may be on paper.
    from app.services.printing import on_order_reversed

    await on_order_reversed(session, order, staff_id=staff_id)
    # Who authorised this, structurally and not only in the memo prose (M15-T7).
    await record_approval(
        session, business_id, action=kind, approver=manager, requested_by=staff_id,
        order_id=order_id, amount=Decimal(order.total or 0), note=note, created_at=now,
    )
    # In the order in which a sale takes them, the journal last: the other way
    # round, a sale with the same voucher and this one would wait for each other.
    # Vouchers (M8-T4): the use goes back to the code.
    await reverse_voucher(session, business_id, order_id)
    # Points (M8-T2): what this order earned is taken back, what it spent returns.
    await reverse_points_for_order(session, business_id, order_id, staff_id=staff_id, created_at=now, memo=tag)

    # The books (M6-T4): a void flips the sale's entry; a refund posts returns
    # per method (and inventory back when restocked). Same transaction.
    from app.services.posting import post_event, reverse_event

    if kind == "void":
        await reverse_event(
            session, business_id, "OrderVoided", source_type="order", source_id=order_id,
            original_event_type="OrderCompleted", memo=tag, posted_at=now, created_by=staff_id,
        )
    else:
        components: dict[str, Decimal] = {}
        for p in reversal.reversing_payments:
            key = f"refund:{p.method}"
            components[key] = components.get(key, Decimal(0)) + (-Decimal(p.amount))
        if restock:
            components["cogs_reversal"] = sum(
                ((Decimal(l.unit_cost_at_sale or 0) * Decimal(-l.quantity)) for l in reversal.reversing_lines), Decimal(0)
            ).quantize(TWO_PLACES)
        # Undo what the sale reclassified (M7-T4b) — read back from the sale's
        # own journal lines, never re-derived from today's settings, so a refund
        # after a rate change still undoes exactly what was posted.
        for component, amount in (await _fiscal_lines_of_sale(session, order_id)).items():
            components[f"{component}_reversal"] = amount
        await post_event(
            session, business_id, "OrderRefunded", components, source_type="order", source_id=order_id,
            memo=tag, posted_at=now, created_by=staff_id,
        )
    return reversal


FISCAL_COMPONENTS = ("discount", "promo", "voucher", "tax", "service_charge", "delivery_fee", "rounding_up", "rounding_down")


async def _fiscal_lines_of_sale(session: AsyncSession, order_id: uuid.UUID) -> dict[str, Decimal]:
    """component -> amount the sale's OrderCompleted entry posted for it (the
    debit side; every component is one balanced Dr/Cr pair)."""
    from app.models import JournalEntry, JournalLine

    entry = (
        await session.execute(
            select(JournalEntry).where(
                JournalEntry.source_type == "order", JournalEntry.source_id == order_id,
                JournalEntry.event_type == "OrderCompleted",
            )
        )
    ).scalar_one_or_none()
    if entry is None:
        return {}
    rows = (
        await session.execute(
            select(JournalLine.memo, func.sum(JournalLine.debit))
            .where(JournalLine.entry_id == entry.id, JournalLine.memo.in_(FISCAL_COMPONENTS))
            .group_by(JournalLine.memo)
        )
    ).all()
    return {memo: Decimal(amount).quantize(TWO_PLACES) for memo, amount in rows if Decimal(amount) > 0}


async def load_receipt(session: AsyncSession, *, business_id: uuid.UUID, order_id: uuid.UUID) -> dict:
    """Everything a printed receipt needs, in one shape (M4-T2)."""
    order = await session.get(Order, order_id)
    if order is None or order.business_id != business_id:
        raise OrderNotFound()
    staff_name = None
    if order.staff_id is not None:
        staff = await session.get(Staff, order.staff_id)
        staff_name = staff.name if staff else None
    customer_name = None
    if order.customer_id is not None:
        from app.models import Customer
        customer = await session.get(Customer, order.customer_id)
        customer_name = customer.name if customer else None
    lines = (
        await session.execute(
            select(OrderLine).where(OrderLine.order_id == order_id).order_by(*in_entry_order(OrderLine))
        )
    ).scalars().all()
    line_ids = [l.id for l in lines]
    mods_by_line: dict[uuid.UUID, list[OrderLineModifier]] = {}
    if line_ids:
        for snap in (await session.execute(
            select(OrderLineModifier).where(OrderLineModifier.order_line_id.in_(line_ids)).order_by(*in_entry_order(OrderLineModifier))
        )).scalars():
            mods_by_line.setdefault(snap.order_line_id, []).append(snap)
    item_names = {}
    variant_names = {}
    size_names = {}   # till-5a: the size as written for the customer (svc-4 rule)
    for l in lines:
        if l.item_id not in item_names:
            item = await session.get(Item, l.item_id)
            item_names[l.item_id] = item.name if item else "?"
        if l.variant_id and l.variant_id not in variant_names:
            v = await session.get(ItemVariant, l.variant_id)
            # The size is written whenever the product has sizes, "Standar"
            # included, and never for a product with only one (svc-4): the same
            # rule as the till, the kitchen slip and the printed receipt.
            sizes = (await session.execute(
                select(func.count(ItemVariant.id)).where(ItemVariant.item_id == l.item_id)
            )).scalar_one() if v else 0
            variant_names[l.variant_id] = v.name if v else None
            size_names[l.variant_id] = v.name if v and (not v.is_default or sizes > 1) else None
    payments = (await session.execute(select(Payment).where(Payment.order_id == order_id).order_by(*in_entry_order(Payment)))).scalars().all()
    return {
        "order": order,
        "staff_name": staff_name,
        "customer_name": customer_name,
        "lines": [
            {
                "line": l,
                "item_name": item_names[l.item_id],
                "variant_name": variant_names.get(l.variant_id) if l.variant_id else None,
                "size": size_names.get(l.variant_id) if l.variant_id else None,
                "modifiers": mods_by_line.get(l.id, []),
            }
            for l in lines
        ],
        "payments": payments,
    }


@dataclass(frozen=True)
class OrderSummary:
    """One row of the "which sale was it?" list (M15-T11). `number` is what the
    receipt prints and what a cashier reads back over the counter."""

    id: uuid.UUID
    number: str
    sold_at: datetime
    status: str
    order_type: str
    total: Decimal
    line_count: int
    item_count: int     # what the receipt calls "2 item": see `items_on`
    staff_name: str | None
    customer_name: str | None
    table_label: str | None
    entry_source: str
    order_no: str = ""
    service_date: object = None
    reversed_at: datetime | None = None   # when it was voided or refunded


def items_on(quantity):
    """How many items one line is, counted the way a cashier does: 2 Americano
    are two, half a kilo is one. As SQL, so a list can sum it."""
    return case((quantity == func.trunc(quantity), quantity), else_=1)


def order_number(order_id: uuid.UUID) -> str:
    """The last eight characters of the id, upper case — the same short
    reference the receipt prints (`pos_receipt`)."""
    return str(order_id)[-8:].upper()


async def list_orders(
    session: AsyncSession, *, since: datetime | None = None, until: datetime | None = None,
    q: str = "", staff_id: uuid.UUID | None = None, limit: int = 50, offset: int = 0,
    statuses: tuple[str, ...] = ("completed", "voided", "refunded"),
) -> tuple[list[OrderSummary], int]:
    """Orders newest first, with the count before paging (M15-T11).

    `q` matches the receipt number — the last eight characters of the id, which
    is what a cashier can actually read off a printed slip. Matching is on that
    suffix and is case- and dash-insensitive, so "a1b2c3d4", "A1B2C3D4" and a
    number copied with its dashes all find the same sale.

    Open e-menu tickets are excluded by default: they are not sales yet, they
    have their own screen, and cancelling one is a different action entirely."""
    from app.models import Customer

    # Only a reversed bill looks this up.
    reversed_at = case(
        (Order.status.in_(("voided", "refunded")),
         select(func.max(Approval.created_at))
         .where(Approval.order_id == Order.id, Approval.action.in_(("void", "refund")))
         .correlate(Order).scalar_subquery()),
        else_=None,
    )
    which = [
        Order.status.in_(statuses),
        # A cancelled unpaid cart (a QR ticket or a held draft, svc-2) was never
        # a sale: nothing was paid, so it is not a receipt anyone can void. The
        # owner reads those the kitchen made beside this list (cancelled_bills.py).
        (Order.cart.is_(None)) | (~Order.cart.has_key("cancelled")),
        *_asked_for(q, staff_id),
    ]
    if since is not None:
        which.append(Order.sold_at >= since)
    if until is not None:
        which.append(Order.sold_at < until)
    total = (await session.execute(select(func.count(Order.id)).where(*which))).scalar_one()
    page = (await session.execute(
        select(Order, Staff.name, Customer.name, reversed_at)
        .outerjoin(Staff, Staff.id == Order.staff_id)
        .outerjoin(Customer, Customer.id == Order.customer_id)
        .where(*which).order_by(Order.sold_at.desc(), Order.id).offset(offset).limit(limit)
    )).all()
    # The items of these bills only: adding up those of a whole year first is what made this list slow.
    counted = {order_id: (n, cups) for order_id, n, cups in (await session.execute(
        select(OrderLine.order_id, func.count(OrderLine.id), func.sum(items_on(OrderLine.quantity)))
        .where(OrderLine.order_id.in_([row[0].id for row in page]), OrderLine.quantity > 0).group_by(OrderLine.order_id)
    )).all()} if page else {}
    rows = [(o, staff_name, customer_name, *counted.get(o.id, (0, 0)), undone) for o, staff_name, customer_name, undone in page]
    return [
        OrderSummary(
            id=o.id, number=order_number(o.id), sold_at=o.sold_at, status=o.status,
            order_type=o.order_type, total=Decimal(o.total), line_count=int(n), item_count=int(cups),
            staff_name=staff_name, customer_name=customer_name, table_label=o.table_label,
            entry_source=o.entry_source, order_no=service_label(o) if o.service_number else "",
            service_date=o.service_date, reversed_at=undone,
        )
        for o, staff_name, customer_name, n, cups, undone in rows
    ], int(total)


def _asked_for(q: str, staff_id: uuid.UUID | None, person=Order.staff_id) -> list:
    """The list's search and cashier filter, as conditions on `orders`. `person`: whose bill it is."""
    found = [person == staff_id] if staff_id is not None else []
    needle = (q or "").strip().replace("-", "").replace("#", "").upper()
    if needle:
        number = func.upper(func.right(func.cast(Order.id, Text), 8))
        # A short all-digit query is a daily service number ("042"); anything
        # else is the receipt reference. The list always carries the date.
        if needle.isdigit() and len(needle) <= 5:
            found.append((Order.service_number == int(needle)) | number.like(f"%{needle}%"))
        else:
            found.append(number.like(f"%{needle}%"))
    return found


async def bills_by_day(
    session: AsyncSession, *, since: datetime, until: datetime, q: str = "", staff_id: uuid.UUID | None = None,
) -> tuple[list[tuple], list[tuple]]:
    """What the day headers of that list add up: (sold_at, status, total) of
    every bill sold in [since, until), and (refunded_at, sold_at, total) of
    every bill whose money went back in it, whenever it was sold."""
    asked = _asked_for(q, staff_id)
    sold = (await session.execute(
        select(Order.sold_at, Order.status, Order.total).where(
            Order.status != "open", Order.sold_at >= since, Order.sold_at < until,
            (Order.cart.is_(None)) | (~Order.cart.has_key("cancelled")), *asked)
    )).all()
    refunds = (await session.execute(
        select(Approval.created_at, Order.sold_at, Order.total).join(Order, Order.id == Approval.order_id).where(
            Approval.action == "refund", Order.status == "refunded",
            Approval.created_at >= since, Approval.created_at < until, *asked)
    )).all()
    return sold, refunds


async def void_order(
    session: AsyncSession, *, business_id: uuid.UUID, order_id: uuid.UUID,
    staff_id: uuid.UUID | None, manager_pin: str, note: str | None = None,
) -> Reversal:
    """The order never happened: everything reversed, stock back on the shelf."""
    manager = await verify_manager_pin(session, manager_pin, business_id=business_id, acting_staff_id=staff_id)
    return await _reverse(session, business_id=business_id, order_id=order_id, staff_id=staff_id,
                          manager=manager, kind="void", restock=True, note=note)


async def refund_order(
    session: AsyncSession, *, business_id: uuid.UUID, order_id: uuid.UUID,
    staff_id: uuid.UUID | None, manager_pin: str, restock: bool = True, note: str | None = None,
) -> Reversal:
    """Money back. `restock=False` when the goods are not coming back (eaten,
    spoiled): revenue and payments reverse, stock does not — no movement row."""
    manager = await verify_manager_pin(session, manager_pin, business_id=business_id, acting_staff_id=staff_id)
    return await _reverse(session, business_id=business_id, order_id=order_id, staff_id=staff_id,
                          manager=manager, kind="refund", restock=restock, note=note)
