"""Bills that were cancelled before anybody paid (siap-batal-1).

The kitchen made it, the table left, the cashier cancelled the bill. It is not a
sale and not a refund: nothing was paid, so it is in no total, no count, no
average and no tax. But food went out and no money came in, so the owner has to
see every one of them.

Which ones: every bill of which something was sent to the kitchen (`cart.batches`),
also when its items were taken off one by one first. An order nobody sent (put
aside, or a guest's order the cashier refused) made no food and is left out.

Its day is the day it was cancelled and its person is who cancelled it. The
owner's list, the night message and the warning about cancelling
(jobs/rules.py) all read it here, so what the warning counts can be found.

What it comes to is everything that was ordered on it (siap-batal-rapi-1): what
stood on it at the end, with its tax, and what had been taken off item by item
before that, at the menu price.

A dish taken off a bill that is then paid (siap-batal-rapi-2) is the same kind
of loss: the kitchen had it and the bill does not hold it. It is kept in
`cart.voids` (services/bills.py), only for what was sent; a line taken off
before that is ordinary typing and leaves nothing behind. It is told with its
bill, on the day that bill was paid, and counts in no total either.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import Decimal

from sqlalchemy import DateTime, Uuid, and_, case, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Order, Staff
from app.services.kitchen import BILL_OPEN_DAYS
from app.services.orders import _asked_for, order_number
from app.services.service_numbers import service_label

_NEVER_PAID = func.coalesce(Order.cart.has_key("cancelled"), False)
_SENT = func.coalesce(Order.cart.has_key("batches"), False)
_TAKEN_OFF = func.coalesce(Order.cart.has_key("voids"), False)
_AT = cast(Order.cart["cancelled"]["at"].astext, DateTime(timezone=True))
_BY = func.coalesce(cast(Order.cart["cancelled"]["staff_id"].astext, Uuid), Order.staff_id)

# For whoever counts every bill of a cashier: whose it is and when it happened.
# An order that was never sent and never paid is no bill at all.
PERSON = case((_NEVER_PAID, _BY), else_=Order.staff_id)
MOMENT = case((_NEVER_PAID, _AT), else_=Order.sold_at)
IS_A_BILL = or_(~_NEVER_PAID, _SENT)
# A bill keeps the time it was opened: how far back to look for one that is cancelled now.
OPENED_BEFORE = timedelta(days=BILL_OPEN_DAYS)


@dataclass(frozen=True)
class CancelledBill:
    id: uuid.UUID
    number: str
    order_no: str
    service_date: object
    order_type: str
    table_label: str | None
    guest_name: str | None
    total: Decimal
    item_count: int
    cancelled_at: datetime
    cancelled_by: str | None
    reason: str | None
    taken_off: list["CancelledLine"]


@dataclass(frozen=True)
class CancelledLine:
    name: str
    size: str | None
    quantity: Decimal
    unit_price: Decimal
    line_total: Decimal
    modifiers: list[str] = field(default_factory=list)
    notes: str | None = None
    sent: bool = True                # False: it stood on the bill and never went out to be made
    reason: str | None = None        # why it was taken off by itself, and when and by whom
    at: datetime | None = None
    by: str | None = None


def never_paid(order: Order) -> bool:
    return "cancelled" in (order.cart or {})


def _which(*, since: datetime | None, until: datetime | None, q: str, staff_id: uuid.UUID | None) -> list:
    which = [Order.status == "voided", _NEVER_PAID, _SENT, *_asked_for(q, staff_id, _BY)]
    if since is not None:
        which += [Order.sold_at >= since - OPENED_BEFORE, _AT >= since]
    if until is not None:
        which += [Order.sold_at < until, _AT < until]
    return which


async def cancelled_bills(
    session: AsyncSession, *, since: datetime | None = None, until: datetime | None = None,
    q: str = "", staff_id: uuid.UUID | None = None,
) -> list[CancelledBill]:
    """Those cancelled in [since, until), newest first."""
    rows = (await session.execute(
        select(Order, _AT, Staff.name).outerjoin(Staff, Staff.id == _BY)
        .where(and_(*_which(since=since, until=until, q=q, staff_id=staff_id))).order_by(_AT.desc(), Order.id)
    )).all()
    names = await _names(session, [order for order, _, _ in rows])
    return [_bill(order, at, name, names) for order, at, name in rows]


async def count_cancelled(
    session: AsyncSession, *, since: datetime | None = None, until: datetime | None = None,
    q: str = "", staff_id: uuid.UUID | None = None,
) -> int:
    return (await session.execute(
        select(func.count(Order.id)).where(and_(*_which(since=since, until=until, q=q, staff_id=staff_id)))
    )).scalar_one()


async def taken_off_of(session: AsyncSession, order_ids: list[uuid.UUID]) -> dict[uuid.UUID, list[CancelledLine]]:
    """Per bill what was cancelled off it after it had been sent; bills without any are left out."""
    if not order_ids:
        return {}
    orders = (await session.execute(select(Order).where(Order.id.in_(order_ids), _TAKEN_OFF))).scalars().all()
    names = await _names(session, orders)
    return {o.id: taken_off(o, names) for o in orders}


async def taken_off_paid(session: AsyncSession, *, since: datetime, until: datetime) -> list[CancelledLine]:
    """The same for all bills paid in [since, until) together."""
    orders = (await session.execute(
        select(Order).where(Order.status != "open", ~_NEVER_PAID, _TAKEN_OFF, Order.sold_at >= since, Order.sold_at < until)
    )).scalars().all()
    return [l for o in orders for l in taken_off(o)]


async def _names(session: AsyncSession, orders: list[Order]) -> dict[str, str]:
    """Who took something off these bills."""
    ids = {v["staff_id"] for o in orders for v in (o.cart or {}).get("voids", []) if v.get("staff_id")}
    if not ids:
        return {}
    rows = await session.execute(select(Staff.id, Staff.name).where(Staff.id.in_([uuid.UUID(i) for i in ids])))
    return {str(i): name for i, name in rows.all()}


def pieces(lines: list[CancelledLine]) -> int:
    """2 Americano are two, half a kilo is one: as every list counts them."""
    return sum(int(l.quantity) if l.quantity == int(l.quantity) else 1 for l in lines)


def worth(lines: list[CancelledLine]) -> Decimal:
    return sum((l.line_total for l in lines), Decimal(0))


def _bill(order: Order, at: datetime, name: str | None, names: dict[str, str]) -> CancelledBill:
    lines, off = lines_of(order), taken_off(order, names)
    return CancelledBill(
        id=order.id, number=order_number(order.id), order_no=service_label(order) if order.service_number else "",
        service_date=order.service_date, order_type=order.order_type, table_label=order.table_label, guest_name=order.guest_name,
        # The order itself only knows what was left on it.
        total=(Decimal(order.total) if lines else Decimal(0)) + worth(off),
        item_count=pieces(lines + off),
        cancelled_at=at, cancelled_by=name,
        reason=order.cart["cancelled"].get("reason") or (off[-1].reason if off and not lines else None),
        taken_off=off,
    )


def _line(l: dict, line_total: Decimal, **more) -> CancelledLine:
    return CancelledLine(
        name=l["item_name"], size=l.get("variant_name"), quantity=Decimal(l["quantity"]), unit_price=Decimal(l.get("unit_price") or 0),
        line_total=line_total, modifiers=list(l.get("modifier_names", [])), notes=l.get("notes"), **more,
    )


def lines_of(order: Order) -> list[CancelledLine]:
    """What was on the bill when it was cancelled, the free items of a promo included, as a receipt writes them,
    and of each if it had been sent."""
    cart = order.cart or {}
    lines = cart.get("lines", [])
    if not lines:
        return []
    return [
        _line(l, Decimal(l["quantity"]) * Decimal(l.get("unit_price") or 0) - Decimal(l.get("line_discount") or 0), sent=bool(l.get("sent_batch")))
        for l in lines
    ] + _gifts(cart)


def _gifts(cart: dict) -> list[CancelledLine]:
    """The free items the bill earned. `free` holds those that went out; a bill from before that was kept says nothing about them."""
    went = None
    if "free" in cart:
        went = {}
        for f in cart["free"]:
            key = (f["promo_id"], f["item_id"])
            went[key] = went.get(key, Decimal(0)) + Decimal(f["quantity"])
    out = []
    for b in cart.get("bonus", []):
        quantity, each = Decimal(b["quantity"]), Decimal(b["line_total"]) / Decimal(b["quantity"])
        key = (b["promo_id"], b["item_id"])
        sent = quantity if went is None else min(quantity, went.get(key, Decimal(0)))
        if went is not None:
            went[key] = went.get(key, Decimal(0)) - sent
        out += [_line({**b, "quantity": q}, each * q, sent=was) for q, was in ((sent, True), (quantity - sent, False)) if q > 0]
    return out


def taken_off(order: Order, names: dict[str, str] | None = None) -> list[CancelledLine]:
    """What had been sent and was then cancelled item by item, oldest first."""
    return [
        _line(v, Decimal(v["quantity"]) * Decimal(v.get("unit_price") or 0), reason=v.get("reason"),
              at=datetime.fromisoformat(v["at"]) if v.get("at") else None, by=(names or {}).get(v.get("staff_id") or ""))
        for v in (order.cart or {}).get("voids", [])
    ]
