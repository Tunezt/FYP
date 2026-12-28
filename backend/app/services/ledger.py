"""The journal (roadmap M6-T2): write balanced entries, read balances.

`post_entry` writes one entry and its lines in the caller's transaction. It
checks the balance in Python only to give a clear error EARLY; the database's
deferred constraint (migration 0015) is the enforcement, and it fires at commit
for any path that bypasses this function. Nothing here updates or deletes: a
correction is a reversing entry (`reverse_entry`).
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal

from sqlalchemy import func, insert, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import as_rows
from app.models import Account, JournalEntry, JournalLine
from app.services.accounts import DEBIT_NORMAL
from app.services.at_hand import held_in

MONEY = Decimal("0.01")


class LedgerInvalid(Exception):
    """`code`: unbalanced, empty, account, side, amount."""

    def __init__(self, code: str, detail: str = ""):
        self.code = code
        self.detail = detail
        super().__init__(f"{code}:{detail}")


@dataclass
class LineSpec:
    account_code: str
    debit: Decimal = Decimal(0)
    credit: Decimal = Decimal(0)
    memo: str | None = None


@dataclass
class EntrySpec:
    lines: list[LineSpec]
    memo: str | None = None
    source_type: str | None = None
    source_id: uuid.UUID | None = None
    event_type: str | None = None
    posted_at: datetime | None = None
    created_by: uuid.UUID | None = None
    id: uuid.UUID = field(default_factory=uuid.uuid4)


async def one_at_a_time(session: AsyncSession, what: str, whose: uuid.UUID) -> None:
    """Hold `what` of this café or person until the transaction ends. Two at once
    would both read the same highest number, and the second would crash."""
    await session.execute(text("select pg_advisory_xact_lock(hashtext(:k))"), {"k": f"{what}:{whose}"})


async def post_entries(session: AsyncSession, business_id: uuid.UUID, entries: list[EntrySpec]) -> None:
    """Several entries in one go, numbered in the order given. Everything is
    looked up and checked first: from the moment the next number is taken, every
    sale of this café waits until the caller commits."""
    if not entries:
        return
    codes = {spec.account_code for e in entries for spec in e.lines}
    hand = held_in(session)
    accounts = hand.accounts if hand is not None and codes <= hand.accounts.keys() else dict((
        await session.execute(select(Account.code, Account.id).where(Account.code.in_(codes), Account.is_active.is_(True)))).all())
    lines: list[dict] = []
    for e in entries:
        if not e.lines:
            raise LedgerInvalid("empty")
        total_debit = total_credit = Decimal(0)
        for line_no, spec in enumerate(e.lines, start=1):
            debit, credit = Decimal(spec.debit or 0).quantize(MONEY), Decimal(spec.credit or 0).quantize(MONEY)
            if debit < 0 or credit < 0:
                raise LedgerInvalid("amount", spec.account_code)
            if (debit == 0) == (credit == 0):
                raise LedgerInvalid("side", spec.account_code)  # exactly one side, non-zero
            if spec.account_code not in accounts:
                raise LedgerInvalid("account", spec.account_code)
            lines.append({"business_id": business_id, "entry_id": e.id, "line_no": line_no, "account_id": accounts[spec.account_code],
                          "debit": debit, "credit": credit, "memo": spec.memo})
            total_debit += debit
            total_credit += credit
        if total_debit != total_credit:
            raise LedgerInvalid("unbalanced", f"debit {total_debit} credit {total_credit}")

    await one_at_a_time(session, "journal", business_id)
    # Entries, their numbers and their lines in one statement: every other sale of the café waits for it.
    new = as_rows(JournalEntry, [
        {"id": e.id, "business_id": business_id, "entry_no": n, "posted_at": e.posted_at, "memo": e.memo,
         "source_type": e.source_type, "source_id": e.source_id, "event_type": e.event_type, "created_by": e.created_by}
        for n, e in enumerate(entries, start=1)]).subquery()
    columns = {c.name: c for c in new.c}
    columns["entry_no"] += select(func.coalesce(func.max(JournalEntry.entry_no), 0)).scalar_subquery()
    columns["posted_at"] = func.coalesce(new.c.posted_at, func.now())
    written = insert(JournalEntry.__table__).from_select(list(columns), select(*columns.values())).returning(JournalEntry.__table__.c.id)
    await session.execute(insert(JournalLine.__table__).from_select(list(lines[0]), as_rows(JournalLine, lines)).add_cte(written.cte("written")))


async def post_entry(session: AsyncSession, business_id: uuid.UUID, *, read_back: bool = True, **entry) -> JournalEntry | None:
    """One entry; the fields are those of `EntrySpec`. A sale does not look at the
    entry afterwards, so it saves the trip of reading it back."""
    spec = EntrySpec(**entry)
    await post_entries(session, business_id, [spec])
    return await session.get_one(JournalEntry, spec.id) if read_back else None


async def entry_lines(session: AsyncSession, entry_id: uuid.UUID) -> list[JournalLine]:
    return (
        await session.execute(select(JournalLine).where(JournalLine.entry_id == entry_id).order_by(JournalLine.line_no, JournalLine.id))
    ).scalars().all()


async def reverse_entry(
    session: AsyncSession, business_id: uuid.UUID, entry: JournalEntry, *, memo: str | None = None,
    event_type: str | None = None, posted_at: datetime | None = None, created_by: uuid.UUID | None = None,
) -> JournalEntry:
    """A new entry with every line flipped. The original stays."""
    lines = await entry_lines(session, entry.id)
    codes = {a.id: a.code for a in (await session.execute(select(Account).where(Account.id.in_([l.account_id for l in lines])))).scalars()}
    return await post_entry(
        session, business_id,
        lines=[LineSpec(account_code=codes[l.account_id], debit=l.credit, credit=l.debit, memo=l.memo) for l in lines],
        memo=memo or f"pembalikan #{entry.entry_no}", source_type=entry.source_type, source_id=entry.source_id,
        event_type=event_type or f"reverse:{entry.event_type}", posted_at=posted_at, created_by=created_by,
    )


async def account_balances(
    session: AsyncSession, *, up_to: datetime | None = None, since: datetime | None = None,
) -> dict[str, Decimal]:
    """{account code: balance in its normal direction} over the posted period.
    Debit-normal accounts: debit − credit; credit-normal: credit − debit."""
    stmt = (
        select(Account.code, Account.type, func.coalesce(func.sum(JournalLine.debit), 0), func.coalesce(func.sum(JournalLine.credit), 0))
        .join(JournalLine, JournalLine.account_id == Account.id)
        .join(JournalEntry, JournalEntry.id == JournalLine.entry_id)
        .group_by(Account.code, Account.type)
    )
    if since is not None:
        stmt = stmt.where(JournalEntry.posted_at >= since)
    if up_to is not None:
        stmt = stmt.where(JournalEntry.posted_at < up_to)
    out: dict[str, Decimal] = {}
    for code, type_, debit, credit in (await session.execute(stmt)).all():
        d, c = Decimal(debit), Decimal(credit)
        out[code] = (d - c) if type_ in DEBIT_NORMAL else (c - d)
    return out


async def trial_balance(session: AsyncSession) -> tuple[Decimal, Decimal]:
    """(Σ debit, Σ credit) over every line — must always be equal."""
    d, c = (await session.execute(select(func.coalesce(func.sum(JournalLine.debit), 0), func.coalesce(func.sum(JournalLine.credit), 0)))).one()
    return Decimal(d), Decimal(c)
