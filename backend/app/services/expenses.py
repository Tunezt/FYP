"""Expenses (roadmap M6-T6): one writer, and it keeps the books.

Every expense row is written here, and the same transaction posts an
`ExpenseIncurred` event through the posting engine (M6-T4) with the
component `expense:<category>` — the rules (M6-T3) decide the account
(`expense:gaji` → 5300, anything unknown → the `expense:*` fallback, 5900).
So an expense the owner states over WhatsApp lands on the P&L (M6-T5)
without a second code path knowing any account code.

`ledger_amount` is what actually hits the P&L. It defaults to the expense
amount. A receipt whose matched lines were already capitalised as a goods
receipt (GoodsReceived → Persediaan) passes only the *remainder* — the part
the ledger has not seen — so the same rupiah is never both inventory and
expense. The expense row still carries the full receipt total: that is what
the owner paid, and what the spend history shows.

A wrong one is cancelled, never changed (`cancel_expense`): a second row takes
the same amount off again at the same moment, so every sum over this table is
right without knowing about cancelling. Its id is the first one's id with every
hex digit mirrored: that is the link between the two, both ways, and what makes
a second cancel impossible.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import Text, case, cast, func, select
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.models import Business, CashMovement, Expense, Item, JournalEntry, Receipt, Shift, Staff, StockMovement
from app.services.ledger import reverse_entry
from app.services.posting import post_event

MONEY = Decimal("0.01")
DEFAULT_CATEGORY = "lainnya"


class ExpenseInvalid(Exception):
    """`code`: amount, missing, cancelled, cancellation."""

    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


def normalize_category(category: str | None) -> str:
    text = (category or "").strip().lower()
    return text or DEFAULT_CATEGORY


async def record_expense(
    session: AsyncSession,
    business_id: uuid.UUID,
    *,
    amount: Decimal,
    description: str | None,
    category: str | None = None,
    source: str = "manual",
    receipt_id: uuid.UUID | None = None,
    occurred_at: datetime | None = None,
    created_by: uuid.UUID | None = None,
    ledger_amount: Decimal | None = None,
) -> Expense:
    amount = Decimal(amount).quantize(MONEY)
    if amount <= 0:
        raise ExpenseInvalid("amount")
    posted = amount if ledger_amount is None else Decimal(ledger_amount).quantize(MONEY)
    if posted < 0 or posted > amount:
        raise ExpenseInvalid("amount")
    occurred_at = occurred_at or datetime.now(timezone.utc)
    category = normalize_category(category)

    expense = Expense(
        business_id=business_id, amount=amount, category=category, description=description,
        source=source, receipt_id=receipt_id, occurred_at=occurred_at,
    )
    session.add(expense)
    await session.flush()
    # Same transaction: if the books refuse, the expense row goes with them.
    await post_event(
        session, business_id, "ExpenseIncurred", {f"expense:{category}": posted},
        source_type="expense", source_id=expense.id, memo=description or f"pengeluaran {category}",
        posted_at=occurred_at, created_by=created_by,
    )
    return expense


# ── cancelling ──────────────────────────────────────────────────────────────


def other_half(expense_id: uuid.UUID) -> uuid.UUID:
    """The id of the row that cancels this one, and of the row a cancellation is about."""
    return uuid.UUID(int=expense_id.int ^ ((1 << 128) - 1))


def _other_half_sql(column):
    return cast(func.translate(cast(column, Text), "0123456789abcdef", "fedcba9876543210"), UUID(as_uuid=True))


def still_counts():
    """SQL: a cost that nobody cancelled, and not a cancellation itself."""
    half = aliased(Expense)
    return (Expense.amount > 0) & ~select(half.id).where(half.id == _other_half_sql(Expense.id)).exists()


def list_order() -> tuple:
    """Newest first; a cancellation stands right under what it cancels."""
    pair = case((Expense.amount < 0, _other_half_sql(Expense.id)), else_=Expense.id)
    return Expense.occurred_at.desc(), pair, Expense.amount.desc()


async def cancel_expense(
    session: AsyncSession, business: Business, expense_id: uuid.UUID, *, reason: str | None = None,
    cancelled_by: uuid.UUID | None = None,
) -> Expense:
    """Take one expense back, on its own day. What it did is undone and nothing else:

    * the journal: its own entry reversed. Goods from a nota stay in stock and in
      Persediaan: the average cost they were mixed into cannot be unmixed exactly;
    * paid from a drawer that is still open: the money counts as in the drawer again;
    * paid from a drawer that was counted already: that count stands. The books take
      the amount as missing from that drawer instead, so Kas stays what was counted.
    """
    # Held until the end: a second screen waits here and then finds the cancellation.
    original = (await session.execute(
        select(Expense).where(Expense.id == expense_id).with_for_update().execution_options(populate_existing=True)
    )).scalar_one_or_none()
    if original is None:
        raise ExpenseInvalid("missing")
    if original.amount <= 0:
        raise ExpenseInvalid("cancellation")
    if await session.get(Expense, other_half(original.id)) is not None:
        raise ExpenseInvalid("cancelled")

    en = getattr(business, "language_preference", "id") == "en"
    reason = " ".join((reason or "").split())
    words = f"{'Cancelled' if en else 'Pembatalan'}: {original.description or original.category}" + (f" ({reason})" if reason else "")
    back = Expense(
        id=other_half(original.id), business_id=business.id, amount=-original.amount, category=original.category,
        description=words, source=original.source, receipt_id=original.receipt_id, occurred_at=original.occurred_at,
    )
    session.add(back)
    await session.flush()

    paid = (await session.execute(
        select(CashMovement).where(CashMovement.expense_id == original.id, CashMovement.shift_id.is_not(None))
    )).scalar_one_or_none()
    # A drawer cannot be closed while this is being written.
    drawer = (await session.execute(
        select(Shift).where(Shift.id == paid.shift_id).with_for_update(read=True).execution_options(populate_existing=True)
    )).scalar_one() if paid is not None else None
    if drawer is not None and drawer.status == "open":
        # No journal entry of its own: the reversed one below brings the money back.
        session.add(CashMovement(
            business_id=business.id, shift_id=drawer.id, staff_id=cancelled_by, kind="cash_in", via="owner",
            amount=original.amount, reason=words, expense_id=back.id,
        ))
        await session.flush()

    entries = (await session.execute(
        select(JournalEntry).where(
            JournalEntry.source_type == "expense", JournalEntry.source_id == original.id, JournalEntry.event_type == "ExpenseIncurred",
        ).order_by(JournalEntry.entry_no)
    )).scalars().all()
    for entry in entries:
        await reverse_entry(session, business.id, entry, memo=words, posted_at=entry.posted_at, created_by=cancelled_by)
    if entries and drawer is not None and drawer.status != "open":
        await post_event(
            session, business.id, "ShiftClosed", {"variance_short": original.amount}, source_type="expense", source_id=original.id,
            memo=words, posted_at=drawer.closed_at, created_by=cancelled_by,
        )
    return back


async def expense_views(session: AsyncSession, rows: list[Expense]) -> list[dict]:
    """Expenses as the owner's page shows them: what was cancelled, what is a
    cancellation, and what the question before a cancel has to say."""
    if not rows:
        return []
    halves = dict((await session.execute(
        select(Expense.id, Expense.created_at).where(Expense.id.in_([other_half(r.id) for r in rows]), Expense.amount < 0)
    )).all())
    can = [r for r in rows if r.amount > 0 and other_half(r.id) not in halves]
    drawers = {
        expense_id: {"cashier": name, "open": status == "open"} for expense_id, name, status in await session.execute(
            select(CashMovement.expense_id, Staff.name, Shift.status)
            .join(Shift, Shift.id == CashMovement.shift_id).join(Staff, Staff.id == Shift.staff_id)
            .where(CashMovement.expense_id.in_([r.id for r in can])))
    } if can else {}
    goods = await _goods_of(session, {r.receipt_id for r in can if r.source == "receipt" and r.receipt_id is not None})
    return [
        {
            **{k: getattr(r, k) for k in ("id", "amount", "category", "description", "source", "receipt_id", "occurred_at")},
            "cancelled_at": r.created_at if r.amount < 0 else halves.get(other_half(r.id)),
            "cancels": other_half(r.id) if r.amount < 0 else None,
            "can_cancel": r.amount > 0 and other_half(r.id) not in halves,
            "drawer": drawers.get(r.id),
            "goods": goods.get(r.receipt_id, []) if r.source == "receipt" else [],
        }
        for r in rows
    ]


async def _goods_of(session: AsyncSession, receipt_ids: set[uuid.UUID]) -> dict[uuid.UUID, list[str]]:
    """What each photographed nota brought into stock, by name."""
    if not receipt_ids:
        return {}
    out: dict[uuid.UUID, list[str]] = {}
    for receipt_id, matched in await session.execute(
        select(Receipt.id, Receipt.parsed_data["draft"]["matched"]).where(Receipt.id.in_(receipt_ids))
    ):
        out[receipt_id] = [m["item_name"] for m in matched or []]
    for receipt_id, name in await session.execute(
        select(StockMovement.source_id, Item.name).join(Item, Item.id == StockMovement.item_id)
        .where(StockMovement.source_type == "receipt", StockMovement.source_id.in_(receipt_ids)).order_by(Item.name)
    ):
        out.setdefault(receipt_id, []).append(name)
    return {k: list(dict.fromkeys(v)) for k, v in out.items()}
