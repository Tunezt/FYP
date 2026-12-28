"""Shifts (roadmap M7-T1): a cashier's till session.

Open with a float, sell, close with a count. While a shift is open the
expectation is live (float + cash payments attributed to the shift); at
close it is written to the row together with the count and the variance,
and never changed again — a wrong count is a note and the next shift's
problem, not an edit.

Attribution: `create_order` stamps the cashier's open shift on the order
and its payments; a reversal stamps the *acting* cashier's open shift on the
reversing payments, because the refund leaves that till. A sale typed in from
paper belongs to the drawer its cash went into (`shift_at`), as long as nobody
counted that one yet. A sale with no open
shift is still a sale (`shift_id` NULL) — M7 discipline is about the count,
not about refusing customers.

The expectation (M7-T3) is float + cash payments − cash refunds + cash in
− cash out, over everything attributed to this till. Closing writes it with
the count and the variance, and posts the variance to the ledger in the same
transaction: short is an expense, over is income against the same account.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import OPEN
from app.models import CashMovement, Payment, Shift, Staff
from app.services.at_hand import held_in
from app.services.ledger import one_at_a_time
from app.services.posting import post_event

MONEY = Decimal("0.01")


class ShiftInvalid(Exception):
    """`code`: already_open, float, not_open, closed, counted."""

    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class CashSummary:
    opening_float: Decimal
    cash_sales: Decimal     # cash taken (positive cash payments)
    cash_refunds: Decimal   # cash handed back (reversing cash payments), as a positive number
    cash_in: Decimal        # cash movements into the drawer (M7-T2)
    cash_out: Decimal       # petty cash, supplier paid in cash, bank drop, as a positive number
    expected_cash: Decimal  # float + sales − refunds + in − out


async def current_shift(session: AsyncSession, staff_id: uuid.UUID | None) -> Shift | None:
    if staff_id is None:
        return None
    return (
        await session.execute(select(Shift).where(Shift.staff_id == staff_id, Shift.status == OPEN))
    ).scalar_one_or_none()


async def open_shift_id(session: AsyncSession, staff_id: uuid.UUID | None) -> uuid.UUID | None:
    """The drawer this money goes into. It cannot be closed until the caller is
    done, so the count always includes this sale; sales do not wait for each other."""
    if staff_id is None:
        return None
    hand = held_in(session)
    if hand is not None and staff_id in hand.shift:
        return hand.shift[staff_id]
    found = (
        await session.execute(
            select(Shift.id).where(Shift.staff_id == staff_id, Shift.status == OPEN).with_for_update(read=True)
        )
    ).scalar_one_or_none()
    if hand is not None:
        hand.shift[staff_id] = found
    return found


async def shift_at(session: AsyncSession, staff_id: uuid.UUID | None, at: datetime) -> Shift | None:
    """The shift this cashier had at `at`, open still or closed since: where the cash
    of a paper note went. A note says no seconds, so a drawer opened at 08.00.40 was
    there at 08.00."""
    if staff_id is None:
        return None
    return (
        await session.execute(
            select(Shift).where(
                Shift.staff_id == staff_id, func.date_trunc("minute", Shift.opened_at) <= at,
                or_(Shift.status == OPEN, Shift.closed_at > at),
            ).order_by(Shift.opened_at.desc(), Shift.id).limit(1)
        )
    ).scalar_one_or_none()


async def still_open(session: AsyncSession, shift_id: uuid.UUID | None) -> uuid.UUID | None:
    """That drawer, when nobody counted it yet; it cannot be closed until the caller is done."""
    if shift_id is None:
        return None
    return (
        await session.execute(select(Shift.id).where(Shift.id == shift_id, Shift.status == OPEN).with_for_update(read=True))
    ).scalar_one_or_none()


async def open_shift(
    session: AsyncSession, business_id: uuid.UUID, *, staff_id: uuid.UUID,
    opening_float: Decimal, opened_at: datetime | None = None,
) -> Shift:
    opening_float = Decimal(opening_float).quantize(MONEY)
    if opening_float < 0:
        raise ShiftInvalid("float")
    await one_at_a_time(session, "shift", staff_id)
    if await current_shift(session, staff_id) is not None:
        raise ShiftInvalid("already_open")
    shift = Shift(business_id=business_id, staff_id=staff_id, status="open", opening_float=opening_float)
    if opened_at is not None:
        shift.opened_at = opened_at
    session.add(shift)
    await session.flush()
    return shift


async def cash_summary(session: AsyncSession, shift: Shift) -> CashSummary:
    return (await cash_summaries(session, [shift]))[shift.id]


async def cash_summaries(session: AsyncSession, shifts: list[Shift]) -> dict[uuid.UUID, CashSummary]:
    """What each drawer should hold: float + cash payments − cash refunds
    + cash in − cash out, over everything stamped with that shift. Only
    movements that went through the drawer carry a shift (M7-T2), so this
    counts all of them."""
    # Imported here, not at module scope: cash.py needs open_shift_id from us.
    from app.services.cash import OUTFLOWS

    ids = [shift.id for shift in shifts]
    paid = {
        shift_id: (taken, handed_back) for shift_id, taken, handed_back in await session.execute(
            select(
                Payment.shift_id,
                func.coalesce(func.sum(func.greatest(Payment.amount, 0)), 0),
                func.coalesce(func.sum(func.least(Payment.amount, 0)), 0),
            ).where(Payment.shift_id.in_(ids), Payment.method == "cash").group_by(Payment.shift_id)
        )
    }
    outflow = CashMovement.kind.in_(OUTFLOWS)
    moved = {
        shift_id: (moved_in, moved_out) for shift_id, moved_in, moved_out in await session.execute(
            select(
                CashMovement.shift_id,
                func.coalesce(func.sum(case((outflow, 0), else_=CashMovement.amount)), 0),
                func.coalesce(func.sum(case((outflow, CashMovement.amount), else_=0)), 0),
            ).where(CashMovement.shift_id.in_(ids)).group_by(CashMovement.shift_id)
        )
    }
    out = {}
    for shift in shifts:
        taken, handed_back = paid.get(shift.id, (0, 0))
        moved_in, moved_out = moved.get(shift.id, (0, 0))
        cash_sales, cash_refunds = Decimal(taken).quantize(MONEY), (-Decimal(handed_back)).quantize(MONEY)
        cash_in, cash_out = Decimal(moved_in).quantize(MONEY), Decimal(moved_out).quantize(MONEY)
        opening = Decimal(shift.opening_float).quantize(MONEY)
        out[shift.id] = CashSummary(
            opening, cash_sales, cash_refunds, cash_in, cash_out,
            opening + cash_sales - cash_refunds + cash_in - cash_out,
        )
    return out


async def close_shift(
    session: AsyncSession, shift: Shift, *, counted_cash: Decimal, closed_by: uuid.UUID | None,
    closed_at: datetime | None = None, notes: str | None = None,
) -> Shift:
    # Waits for sales still being written; whoever closed it first has closed it.
    await session.refresh(shift, with_for_update=True)
    if shift.status != "open":
        raise ShiftInvalid("closed")
    counted_cash = Decimal(counted_cash).quantize(MONEY)
    if counted_cash < 0:
        raise ShiftInvalid("counted")
    summary = await cash_summary(session, shift)
    now = closed_at or datetime.now(timezone.utc)
    shift.expected_cash = summary.expected_cash
    shift.counted_cash = counted_cash
    shift.variance = counted_cash - summary.expected_cash
    shift.status = "closed"
    shift.closed_at = now
    shift.closed_by = closed_by
    shift.notes = notes
    shift.updated_at = now
    await session.flush()
    await post_variance(session, shift)
    return shift


async def post_variance(session: AsyncSession, shift: Shift) -> None:
    """The variance is real money that left or arrived without a sale, so it
    goes on the books like anything else (M7-T3). Short is an expense, over is
    that same account credited. A shift that counted exactly posts nothing.

    Runs in the caller's transaction: if the ledger refuses, the close goes
    with it and the shift is still open."""
    variance = Decimal(shift.variance or 0).quantize(MONEY)
    if variance == 0:
        return
    component = "variance_over" if variance > 0 else "variance_short"
    await post_event(
        session, shift.business_id, "ShiftClosed", {component: abs(variance)},
        source_type="shift", source_id=shift.id,
        memo="Selisih kas saat tutup shift", posted_at=shift.closed_at, created_by=shift.closed_by,
    )


# Counted and expected differ. Cash has no sen, so less than one rupiah is exact.
SHIFT_OFF = (Shift.status == "closed") & (func.abs(Shift.variance) >= 1)


async def list_shifts(session: AsyncSession, *, limit: int = 50, offset: int = 0, off_only: bool = False) -> list[Shift]:
    stmt = select(Shift).order_by(Shift.opened_at.desc(), Shift.id).limit(limit).offset(offset)
    if off_only:
        stmt = stmt.where(SHIFT_OFF)
    return (await session.execute(stmt)).scalars().all()


async def shift_totals(session: AsyncSession, *filters) -> dict:
    """Over every shift there ever was (or every one the filters match), so
    "all exact" is only said when it is so."""
    total, closed, off, short, variance = (
        await session.execute(
            select(
                func.count(Shift.id),
                func.count(Shift.id).filter(Shift.status == "closed"),
                func.count(Shift.id).filter(SHIFT_OFF),
                func.count(Shift.id).filter(SHIFT_OFF, Shift.variance < 0),
                func.coalesce(func.sum(Shift.variance), 0),
            ).where(*filters)
        )
    ).one()
    return {"total": total, "closed": closed, "off": off, "short": short, "variance": Decimal(variance).quantize(MONEY)}


async def shift_view(session: AsyncSession, shift: Shift) -> dict:
    """What both the kiosk and the owner see: the row plus its live cash summary."""
    return (await shift_views(session, [shift]))[0]


async def shift_views(session: AsyncSession, shifts: list[Shift]) -> list[dict]:
    summaries = await cash_summaries(session, shifts)
    names = {s.id: s for s in (await session.execute(select(Staff).where(Staff.id.in_({sh.staff_id for sh in shifts})))).scalars()}
    return [_view(shift, names.get(shift.staff_id), summaries[shift.id]) for shift in shifts]


def _view(shift: Shift, staff: Staff | None, summary: CashSummary) -> dict:
    return {
        "id": shift.id, "staff_id": shift.staff_id, "staff_name": staff.name if staff else "?",
        "status": shift.status, "opening_float": shift.opening_float,
        "opened_at": shift.opened_at, "closed_at": shift.closed_at, "closed_by": shift.closed_by,
        "cash_sales": summary.cash_sales, "cash_refunds": summary.cash_refunds,
        "cash_in": summary.cash_in, "cash_out": summary.cash_out,
        "expected_cash": shift.expected_cash if shift.status == "closed" else summary.expected_cash,
        "counted_cash": shift.counted_cash, "variance": shift.variance, "notes": shift.notes,
    }
