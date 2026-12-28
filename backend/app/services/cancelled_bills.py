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
    reason: str | None = None        # why it was taken off before the bill itself was cancelled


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
    return [_bill(order, at, name) for order, at, name in rows]


async def count_cancelled(
    session: AsyncSession, *, since: datetime | None = None, until: datetime | None = None,
    q: str = "", staff_id: uuid.UUID | None = None,
) -> int:
    return (await session.execute(
        select(func.count(Order.id)).where(and_(*_which(since=since, until=until, q=q, staff_id=staff_id)))
    )).scalar_one()


def _bill(order: Order, at: datetime, name: str | None) -> CancelledBill:
    lines, off = lines_of(order), taken_off(order)
    counted = lines or off
    return CancelledBill(
        id=order.id, number=order_number(order.id), order_no=service_label(order) if order.service_number else "",
        service_date=order.service_date, order_type=order.order_type, table_label=order.table_label, guest_name=order.guest_name,
        # Emptied item by item first, it comes to nothing: then it is what those items cost.
        total=Decimal(order.total) if lines else sum((l.line_total for l in off), Decimal(0)),
        item_count=sum(int(l.quantity) if l.quantity == int(l.quantity) else 1 for l in counted),
        cancelled_at=at, cancelled_by=name,
        reason=order.cart["cancelled"].get("reason") or (off[-1].reason if off and not lines else None),
        taken_off=off,
    )


def _line(l: dict, line_total: Decimal, reason: str | None = None) -> CancelledLine:
    return CancelledLine(
        name=l["item_name"], size=l.get("variant_name"), quantity=Decimal(l["quantity"]), unit_price=Decimal(l.get("unit_price") or 0),
        line_total=line_total, modifiers=list(l.get("modifier_names", [])), notes=l.get("notes"), reason=reason,
    )


def lines_of(order: Order) -> list[CancelledLine]:
    """What was on the bill when it was cancelled, the free items of a promo included, as a receipt writes them."""
    cart = order.cart or {}
    lines = cart.get("lines", [])
    if not lines:
        return []
    return [
        _line(l, Decimal(l["quantity"]) * Decimal(l.get("unit_price") or 0) - Decimal(l.get("line_discount") or 0)) for l in lines
    ] + [_line(f, Decimal(f["line_total"])) for f in cart.get("bonus", [])]


def taken_off(order: Order) -> list[CancelledLine]:
    """What had been sent and was cancelled item by item before that."""
    return [
        _line(v, Decimal(v["quantity"]) * Decimal(v.get("unit_price") or 0), v.get("reason")) for v in (order.cart or {}).get("voids", [])
    ]
