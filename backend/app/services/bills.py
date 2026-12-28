"""Open bills per table (bill-1).

A dine-in table orders, eats, orders again and pays when it leaves. The bill is
an ordinary open order (`status = 'open'`, a `cart`, services/tickets.py); what
this module adds is the idea of *sending*:

  * Every cart line has a `uid`. Lines are *unsent* until the cashier sends
    them; sending stamps them with the batch number (`sent_batch`), writes the
    batch to `cart.batches`, and owes paper for exactly those lines — a Bar
    slip, a Dapur slip and the table's nota (services/printing.py).
  * A sent line is locked. It cannot be edited through the cart; it can only be
    cancelled, with a reason, and the station that may already be making it is
    told on paper (BATAL). The cancellation is kept in `cart.voids`.
  * A dine-in table has at most one open bill. Table labels are compared the
    way people say them ("Meja 7", "meja7" and "7" are one table).
  * A free item a promo gives goes out with the send that earns it
    (`cart.free`), and is cancelled on paper when what earned it is cancelled.
    One that is sold out at that moment is noted (`cart.free_out`) and never
    holds the send up (services/free_items.py).
  * A discount on an item needs the manager's PIN when the settings say so, and
    it is asked at the send: before the table bill with that price is printed.
    The line keeps who said yes (`discount_ok`), so payment does not ask again.
  * Paying a bill that was sent sends whatever is still unsent first, then the
    ordinary sale runs (create_order): stock, costs, payments and the journal
    are written at payment, exactly as for every other order.

Nothing is deleted: a cancelled line leaves the cart's lines and is kept in
`cart.voids` with who, when and why.
"""
from __future__ import annotations

import re
import secrets
import uuid
from dataclasses import replace
from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import OPEN
from app.models import Item, Order
from app.services.orders import DiscountNeedsManager, OrderLineSpec, TicketNotOpen, verify_manager_pin

# Keys a cart line keeps across re-pricing: who it is, which round, and whether it went out.
LINE_META = ("uid", "sent_batch", "sent_at", "guest_ref", "guest_name", "round", "discount_ok")   # its promos and discount travel in `spec_of`


class TableBusy(Exception):
    """The table already has an open bill; add to that one instead."""

    def __init__(self, order: Order):
        self.order = order


class NotSendable(Exception):
    """code: not_dine_in · no_table · addition · nothing"""

    def __init__(self, code: str):
        self.code = code


class SentLineLocked(Exception):
    """A sent line cannot be changed through the cart, only cancelled."""

    def __init__(self, name: str):
        self.name = name


class LineNotFound(Exception):
    pass


class ReasonRequired(Exception):
    pass


class StockShort(Exception):
    """Sending would promise more of a counted item than the books hold, once
    the other open bills' sent items are counted too. Payment would then be
    refused for food already served, so the send is refused instead."""

    def __init__(self, item_name: str, available: Decimal):
        self.item_name = item_name
        self.available = available


def new_uid() -> str:
    return secrets.token_hex(6)


def bare_table(label: str | None) -> str:
    """The name without the word "Meja"/"Table" in front. "Tablet 1" stays whole.
    The screens use the same rule: frontend/lib/table-name.ts."""
    return re.sub(r"^(?:meja|table)(?![a-z])\s*[:.#-]?\s*", "", (label or "").strip(), flags=re.I).strip()


def table_key(label: str | None) -> str | None:
    """How people say a table: "Meja 7", "Table 7", "meja 7", "MEJA7" and "7" are one."""
    s = bare_table(re.sub(r"\s+", " ", (label or "").lower()))
    return s or None


def lines_of(order: Order) -> list[dict]:
    return list((order.cart or {}).get("lines", []))


def sent_lines(order: Order) -> list[dict]:
    return [l for l in lines_of(order) if l.get("sent_batch")]


def unsent_lines(order: Order) -> list[dict]:
    return [l for l in lines_of(order) if not l.get("sent_batch")]


def has_batches(order: Order) -> bool:
    return bool((order.cart or {}).get("batches"))


def spec_of(line: dict) -> OrderLineSpec:
    return OrderLineSpec(
        item_id=uuid.UUID(line["item_id"]),
        variant_id=uuid.UUID(line["variant_id"]) if line.get("variant_id") else None,
        modifier_ids=[uuid.UUID(m) for m in line.get("modifier_ids", [])],
        quantity=Decimal(line["quantity"]),
        notes=line.get("notes"),
        line_discount=Decimal(line.get("line_discount") or 0),
        promos=frozenset(line["promos"]) if line.get("promos") is not None else None,
        sent=line if line.get("sent_batch") else None, discount_ok=line.get("discount_ok"),
    )


def same_line(line: dict, spec: OrderLineSpec) -> bool:
    """Whether a device's copy of a line says what the stored line says."""
    return (
        uuid.UUID(line["item_id"]) == spec.item_id
        and (spec.variant_id is None or (line.get("variant_id") and uuid.UUID(line["variant_id"]) == spec.variant_id))
        and sorted(line.get("modifier_ids", [])) == sorted(str(m) for m in spec.modifier_ids)
        and Decimal(line["quantity"]) == Decimal(spec.quantity)
        and (line.get("notes") or None) == ((spec.notes or "").strip() or None)
    )


def carry_meta(priced: list[dict], metas: list[dict]) -> list[dict]:
    """price_cart returns fresh line dicts in input order; put back each line's
    identity and send state."""
    out = []
    for line, meta in zip(priced, metas):
        kept = {k: meta[k] for k in LINE_META if meta.get(k) is not None}
        out.append({**line, **kept})
    return out


async def lock_order(session: AsyncSession, order: Order) -> Order:
    """Take the row for the rest of the transaction, and read it fresh."""
    locked = (await session.execute(
        select(Order).where(Order.id == order.id).with_for_update().execution_options(populate_existing=True)
    )).scalar_one()
    return locked


async def open_bill_for_table(session: AsyncSession, label: str | None, *, exclude_id: uuid.UUID | None = None) -> Order | None:
    key = table_key(label)
    if key is None:
        return None
    # Names first: the bills of all the other tables stay where they are.
    rows = (await session.execute(
        select(Order.id, Order.table_label).where(Order.status == OPEN, Order.cart.is_not(None), Order.order_type == "dine_in",
                                                  Order.parent_order_id.is_(None), Order.table_label.is_not(None))
        .order_by(Order.created_at, Order.id)
    )).all()
    for o in rows:
        if o.id != exclude_id and table_key(o.table_label) == key:
            return (await session.execute(select(Order).where(Order.id == o.id, Order.status == OPEN))).scalar_one_or_none()
    return None


async def ensure_table_free(session: AsyncSession, business_id: uuid.UUID, *, order_type: str, table_label: str | None,
                            parent_order_id: uuid.UUID | None = None, exclude_id: uuid.UUID | None = None) -> None:
    """One open dine-in bill per table. Serialised per table with an advisory
    lock, so two tablets opening Meja 7 at once cannot both succeed."""
    key = table_key(table_label)
    if order_type != "dine_in" or key is None or parent_order_id is not None:
        return
    await session.execute(text("select pg_advisory_xact_lock(hashtext(:k))"), {"k": f"table:{business_id}:{key}"})
    other = await open_bill_for_table(session, table_label, exclude_id=exclude_id)
    if other is not None:
        raise TableBusy(other)


def free_of(order: Order) -> list[dict]:
    """The free items a promo gave that already went out to be made. They stand
    apart from the lines: nobody ordered them and nobody can change them."""
    return list((order.cart or {}).get("free", []))


def _still_earned(free: list[dict], left: dict) -> tuple[list[dict], list[tuple[dict, Decimal]]]:
    """Split free items into what `left` still covers, the earliest given first, and what goes. Uses `left` up."""
    kept, gone = [], []
    for f in free:
        key, have = (uuid.UUID(f["promo_id"]), uuid.UUID(f["item_id"])), Decimal(f["quantity"])
        stays = min(have, left.get(key, Decimal(0)))
        left[key] = left.get(key, Decimal(0)) - stays
        if stays > 0:
            kept.append({**f, **_free_quantity(f, stays)})
        if stays < have:
            gone.append((f, have - stays))
    return kept, gone


def _free_quantity(f: dict, quantity: Decimal) -> dict:
    from app.services.promos import whole

    return {"quantity": f"{quantity.normalize():f}", "line_total": str(whole(Decimal(f["unit_price"]) * quantity))}


async def _check_stock(session: AsyncSession, order: Order, lines: list[dict]) -> None:
    """Counted items only (a made-to-order drink takes its components at
    payment, as it always has). What this batch needs, plus what every open
    bill has already sent and not yet paid, must be on the books."""
    from app.services.catalog import made_to_order_item_ids

    made_to_order = await made_to_order_item_ids(session)
    wanted: dict[str, Decimal] = {}
    for l in lines:
        if uuid.UUID(l["item_id"]) not in made_to_order:
            wanted[l["item_id"]] = wanted.get(l["item_id"], Decimal(0)) + Decimal(l["quantity"])
    if not wanted:
        return
    from app.services.free_items import PROMISED

    promised: dict[str, Decimal] = {}
    for item_id, _, quantity, times in (await session.execute(PROMISED, {"but_not": None})).all():
        promised[item_id] = promised.get(item_id, Decimal(0)) + Decimal(quantity) * times
    books = {str(i): (name, Decimal(stock)) for i, name, stock in (await session.execute(
        select(Item.id, Item.name, Item.current_stock).where(Item.id.in_([uuid.UUID(i) for i in wanted])))).all()}
    for item_id, qty in wanted.items():
        name, on_books = books.get(item_id, ("", Decimal(0)))
        left = on_books - promised.get(item_id, Decimal(0))
        if left < qty:
            raise StockShort(name, max(left, Decimal(0)))


async def send(session: AsyncSession, *, order: Order, expected_rev: int | None, staff_id: uuid.UUID | None,
               nota: bool = True, now: datetime | None = None, manager_pin: str | None = None) -> Order:
    """Send the bill's unsent lines to be made: batch n, its slips and its nota.
    Under the row lock, so two taps or two tablets cannot send one batch twice."""
    from app.services.tickets import OrderChanged, cart_rev, is_open_order

    order = await lock_order(session, order)
    if order.status != "open" or not is_open_order(order):
        raise TicketNotOpen(order.status)
    if expected_rev is not None and cart_rev(order) != int(expected_rev):
        raise OrderChanged(order.status, cart_rev(order))
    if order.order_type != "dine_in":
        raise NotSendable("not_dine_in")
    if order.parent_order_id is not None:
        raise NotSendable("addition")
    if table_key(order.table_label) is None:
        raise NotSendable("no_table")
    going = unsent_lines(order)
    if not going:
        raise NotSendable("nothing")
    await _check_stock(session, order, going)
    approved = await _approve_discounts(session, order, going, manager_pin=manager_pin, staff_id=staff_id)
    return await _stamp_batch(session, order, going, staff_id=staff_id, nota=nota, now=now, discount_ok=approved)


async def _approve_discounts(session: AsyncSession, order: Order, going: list[dict], *, manager_pin: str | None,
                             staff_id: uuid.UUID | None) -> dict | None:
    """The guest is about to read the discounted price: whoever may say yes to it says so now."""
    from app.services.pricing import pricing_config

    if not any(spec_of(l).unapproved_discount > 0 for l in going) or not (await pricing_config(session, order.business_id)).discount_requires_pin:
        return None
    if not manager_pin:
        raise DiscountNeedsManager()
    approver = await verify_manager_pin(session, manager_pin, business_id=order.business_id, acting_staff_id=staff_id)
    return {"by": str(approver.id), "asked_by": str(staff_id) if staff_id else None}


async def _stamp_batch(session: AsyncSession, order: Order, going: list[dict], *, staff_id, nota: bool, now: datetime | None,
                       discount_ok: dict | None = None, bill_discount: Decimal = Decimal(0)) -> Order:
    from app.services.billing import apply_to_order, bill_fields, cart_line, free_lines, line_money, price_bill
    from app.services.printing import enqueue_for_send

    moment = now or datetime.now(timezone.utc)
    cart = dict(order.cart or {})
    batches = list(cart.get("batches", []))
    n = len(batches) + 1
    going_uids = {l["uid"] for l in going}
    # What the bill comes to now that it goes out, with the free items that are really there.
    bill = await price_bill(session, order.business_id, [cart_line(l) for l in lines_of(order)], at=moment, order_type=order.order_type,
                            bill_discount=bill_discount, cart=cart, order_id=order.id)
    apply_to_order(order, bill)
    lines = []
    for i, l in enumerate(lines_of(order)):
        l = {**l, **line_money(bill, i)}
        if l.get("uid") in going_uids:
            l = {**l, "sent_batch": n, "sent_at": moment.isoformat()}
            if discount_ok is not None and Decimal(l["line_discount"]) > 0:
                l["discount_ok"] = {**discount_ok, "amount": l["line_discount"]}
        lines.append(l)
    free = [{**f, "uid": new_uid(), "sent_batch": n} for f in await free_lines(session, bill, bill.free.new)]
    batches.append({"n": n, "at": moment.isoformat(), "staff_id": str(staff_id) if staff_id else None,
                    "uids": sorted(going_uids), "nota": nota,
                    # what the paper on the table says
                    **({"total": str(order.total), "promos": sorted({a.promo_name for a in bill.promo.applications})} if nota else {})})
    fields = await bill_fields(session, bill)
    order.cart = {**cart, "lines": lines, **fields, "free": free_of(order) + free, "free_out": fields["bonus_out"],
                  "batches": batches, "rev": int(cart.get("rev", 0)) + 1}
    await session.flush()
    await enqueue_for_send(session, order, n=n, lines=[l for l in lines if l.get("uid") in going_uids] + free,
                           staff_id=staff_id, nota=nota)
    return order


async def send_remainder_before_payment(session: AsyncSession, order: Order, *, staff_id: uuid.UUID | None,
                                        bill_discount: Decimal = Decimal(0)) -> Order:
    """Paying a bill that was already sent: anything added since goes out as a
    last batch of slips. No nota, the receipt is about to print."""
    if not has_batches(order):
        return order
    going = unsent_lines(order)
    if not going:
        return order
    return await _stamp_batch(session, order, going, staff_id=staff_id, nota=False, now=None, bill_discount=bill_discount)


async def cancel_sent_line(session: AsyncSession, *, business_id: uuid.UUID, order: Order, uid: str,
                           quantity: Decimal | None, reason: str | None, expected_rev: int | None,
                           staff_id: uuid.UUID | None, now: datetime | None = None) -> Order:
    """Take a sent item (or some of its quantity) off the bill. The reason is
    required and kept; the station is told, or its unprinted slip withdrawn."""
    from app.services.printing import cancel_cart_lines
    from app.services.billing import apply_to_order, bill_fields, cart_line, price_bill
    from app.services.promos import whole
    from app.services.tickets import OrderChanged, _as_it_stands, cart_rev, is_open_order, price_cart

    reason = (reason or "").strip()
    if not reason:
        raise ReasonRequired()
    order = await lock_order(session, order)
    if order.status != "open" or not is_open_order(order):
        raise TicketNotOpen(order.status)
    if expected_rev is not None and cart_rev(order) != int(expected_rev):
        raise OrderChanged(order.status, cart_rev(order))
    cart = dict(order.cart or {})
    lines = list(cart.get("lines", []))
    target = next((l for l in lines if l.get("uid") == uid and l.get("sent_batch")), None)
    if target is None:
        raise LineNotFound()
    have = Decimal(target["quantity"])
    take = have if quantity is None else Decimal(quantity)
    if take <= 0 or take > have:
        raise LineNotFound()
    moment = now or datetime.now(timezone.utc)
    kept = []
    for l in lines:
        if l is target:
            if take < have:
                # Its discount was given on all of them: what stays keeps its share.
                share = whole(Decimal(l.get("line_discount") or 0) * (have - take) / have)
                kept.append({**l, "quantity": str(have - take), "line_discount": str(share)})
        else:
            kept.append(l)
    # A free item that is no longer earned goes with it, the last one given first; so does the note on one that
    # was sold out. What is not sent yet counts towards a minimum, and has given nothing away.
    still = await price_bill(session, business_id, [cart_line(l) if l.get("sent_batch") else replace(cart_line(l), promos=frozenset()) for l in kept],
                             at=moment, order_type=order.order_type, cart=cart, order_id=order.id)
    left = dict(still.free.earned)
    free, no_longer = _still_earned(free_of(order), left)
    cart = {**cart, "free": free, "free_out": _still_earned(cart.get("free_out", []), left)[0]}
    priced, bill = await price_cart(session, business_id=business_id, lines=[_as_it_stands(l) for l in kept],
                                    order_type=order.order_type, check_stock=False, cart=cart, order_id=order.id)
    kept = carry_meta(priced, kept)
    voids = list(cart.get("voids", []))
    voids.append({
        "uid": uid, "item_id": target["item_id"], "item_name": target["item_name"], "variant_name": target.get("variant_name"),
        "modifier_names": list(target.get("modifier_names", [])), "notes": target.get("notes"),
        "prep_station": target.get("prep_station"), "quantity": str(take), "sent_batch": target["sent_batch"],
        "unit_price": target.get("unit_price"), "reason": reason[:200], "at": moment.isoformat(),
        "staff_id": str(staff_id) if staff_id else None,
    })
    order.cart = {
        **cart, "lines": kept, **await bill_fields(session, bill), "voids": voids, "rev": int(cart.get("rev", 0)) + 1,
        "free_cancelled": list(cart.get("free_cancelled", [])) + [{**f, **_free_quantity(f, n), "with": uid, "at": moment.isoformat()} for f, n in no_longer],
    }
    apply_to_order(order, bill)
    await session.flush()
    await cancel_cart_lines(session, order, [(target, take)] + no_longer, kept + free, key=f"void:{len(voids)}", staff_id=staff_id, reason=reason)
    return order


async def cancel_bill_prints(session: AsyncSession, order: Order, *, reason: str | None, staff_id: uuid.UUID | None) -> None:
    """The whole unpaid bill is cancelled: every sent item that may be on a
    slip is cancelled on paper, per station."""
    from app.services.printing import cancel_cart_lines

    going = [(l, Decimal(l["quantity"])) for l in sent_lines(order) + free_of(order)]
    if going:
        await cancel_cart_lines(session, order, going, [], key="cancel", staff_id=staff_id, reason=reason)
