"""Changes the owner has been asked about and not answered yet, and what a YA may write.

The question shows an old and a new figure ("Gula Aren 3 kg -> 8 kg"). Between the question and
the YA the café goes on. What sold meanwhile is not lost: the difference that was shown is what
gets written, on top of the stock of that moment. When something else touched the item (another
number corrected it, the same delivery came in through a nota) the shown figures are no longer
the owner's, so nothing is written and the question is asked again with today's.

Every time the question is shown it is worked out from the stock of now (`with_figures_of_now`),
so the figure the owner read last is the one a YA books, less what was sold after that.

A stock-book photo (services/receipts.py) uses the same lines.
"""
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import func, select, text, true
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.periods import business_day
from app.models import Business, Expense, Item, PendingConfirmation, StockMovement

KIND = "chat_change"
# Selling and cooking: they never repeat a change somebody types or photographs.
_QUIET = ("sale", "sale_void", "refund", "production_in", "production_out")
_QTY = Decimal("0.001")


async def cafe_lock(session: AsyncSession, business_id: uuid.UUID) -> None:
    """One at a time for this café, until the transaction ends: looking whether a nota is already
    saved and saving it. Taken before any row lock. Selling never waits for it."""
    await session.execute(text("select pg_advisory_xact_lock(hashtextextended(:k, 0))"), {"k": f"nota:{business_id}"})


# ── stock lines ──────────────────────────────────────────────────────────────


async def _marks(session: AsyncSession, item_ids: list[uuid.UUID]) -> dict[str, int]:
    """How often each item was changed by anything but selling. A different number later means:
    somebody else was here."""
    rows = await session.execute(
        select(StockMovement.item_id, func.count(StockMovement.id))
        .where(StockMovement.item_id.in_(item_ids), StockMovement.reason.not_in(_QUIET))
        .group_by(StockMovement.item_id)
    )
    return {str(i): n for i, n in rows}


def _stock_line(item: Item, mode: str, amount: Decimal, old: Decimal, mark: int) -> dict:
    amount = amount.quantize(_QTY)
    new = amount if mode == "total" else old + (amount if mode == "added" else -amount)
    return {"type": "stock", "item_id": str(item.id), "item": item.name, "unit": item.unit, "mode": mode,
            "amount": str(amount), "old": str(old), "new": str(new), "mark": mark}


async def stock_lines(session: AsyncSession, wanted: list[tuple[Item, str, Decimal]], **more) -> list[dict]:
    """[(item, "total" | "added" | "used", amount)] as lines with the figures of now. `new` may be
    below zero for "used": the caller has to look."""
    marks = await _marks(session, [i.id for i, _, _ in wanted]) if wanted else {}
    return [{**_stock_line(item, mode, Decimal(amount), Decimal(item.current_stock), marks.get(str(item.id), 0)), "shelf": str(item.current_stock), **more}
            for item, mode, amount in wanted]


async def _locked_items(session: AsyncSession, lines: list[dict]) -> dict[str, Item]:
    ids = {uuid.UUID(l["item_id"]) for l in lines}
    rows = await session.execute(
        select(Item).where(Item.id.in_(ids)).order_by(Item.id).with_for_update().execution_options(populate_existing=True)
    )
    return {str(i.id): i for i in rows.scalars()}


async def settle(session: AsyncSession, lines: list[dict]) -> list[tuple[Item, Decimal]] | None:
    """The item and its new stock for every line, with the rows locked; None when the figures in
    the question are no longer true and it has to be asked again. Two lines on one item: the second
    goes on from the first."""
    items = await _locked_items(session, lines)
    marks = await _marks(session, [i.id for i in items.values()]) if items else {}
    out, stock = [], {}
    for line in lines:
        item = items.get(line["item_id"])
        if item is None or marks.get(line["item_id"], 0) != line["mark"]:
            return None
        new = stock.get(item.id, Decimal(item.current_stock)) + Decimal(line["new"]) - Decimal(line["old"])
        if new < 0:
            return None
        stock[item.id] = new
        out.append((item, new))
    return out


async def with_figures_of_now(session: AsyncSession, changes: list[dict]) -> tuple[list[dict], list[dict]]:
    """(the same changes for a new question, those that cannot be done any more: the item is gone,
    or it would go below zero). The caller names the second ones to the owner.

    `shelf` is the stock when a line was last shown. A count of 6 kg after which 2 kg were sold is
    4 kg now; after somebody else's correction it is 6 kg again, and asked anew."""
    ids = [uuid.UUID(c["item_id"]) for c in changes if c["type"] == "stock"]
    items = {str(i.id): i for i in (await session.execute(
        select(Item).where(Item.id.in_(ids)).execution_options(populate_existing=True))).scalars()} if ids else {}
    marks = await _marks(session, ids) if ids else {}
    fresh, gone, stock = [], [], {}
    for c in changes:
        if c["type"] == "stock":
            key = c["item_id"]
            if key not in items:
                gone.append(c)
                continue
            now, mark, amount = Decimal(items[key].current_stock), marks.get(key, 0), Decimal(c["amount"])
            if c["mode"] == "total" and c.get("shelf") is not None and c["mark"] == mark:
                amount += now - Decimal(c["shelf"])
            line = {**c, **_stock_line(items[key], c["mode"], amount, stock.get(key, now), mark), "shelf": str(now)}
            if Decimal(line["new"]) < 0:
                gone.append(c)
                continue
            c, stock[key] = line, Decimal(line["new"])
        fresh.append(c)
    return fresh, gone


async def refresh(session: AsyncSession, row: PendingConfirmation) -> tuple[list[dict], list[dict]]:
    """The open question as it reads now, for a reminder; a YA is about what the reminder says."""
    fresh, gone = await with_figures_of_now(session, row.payload["changes"])
    if not gone:
        row.payload = {**row.payload, "changes": fresh}
    return fresh, gone


# ── the same purchase twice ──────────────────────────────────────────────────

_SAME_NOTA_DAYS = 3


def _words(s: str | None) -> set[str]:
    return {w for w in re.findall(r"[^\W\d_]{3,}", (s or "").lower())} - {"beli", "bayar", "nota", "untuk", "buat"}


async def same_expenses(session: AsyncSession, business: Business, amount: Decimal, description: str | None) -> list[Expense]:
    """Costs already in the books that this one, typed in chat, may repeat, newest first: the same
    amount from a nota of the last days, or typed today for the same thing."""
    from app.services.expenses import still_counts

    now = datetime.now(timezone.utc)
    rows = (await session.execute(
        select(Expense)
        .where(still_counts(), Expense.amount == amount, func.greatest(Expense.occurred_at, Expense.created_at) >= now - timedelta(days=_SAME_NOTA_DAYS))
        .order_by(Expense.created_at.desc())
    )).scalars().all()
    today = business_day(now, business.timezone, business.day_start_hour)
    return [
        e for e in rows
        if e.source == "receipt" or e.receipt_id is not None
        or business_day(e.created_at, business.timezone, business.day_start_hour) == today
        and (not e.description or not description or _words(e.description) & _words(description))
    ]


async def recorded_lately(session: AsyncSession, amount: Decimal, days: int = 7) -> Expense | None:
    """For "udah kucatat belum?": the newest cost of this amount."""
    from app.services.expenses import still_counts

    since = datetime.now(timezone.utc) - timedelta(days=days)
    return (await session.execute(
        select(Expense).where(still_counts(), Expense.amount == amount, func.greatest(Expense.occurred_at, Expense.created_at) >= since)
        .order_by(Expense.occurred_at.desc()).limit(1)
    )).scalar_one_or_none()


async def booked_lately(session: AsyncSession, minutes: int = 60) -> tuple[list[tuple[Item, Decimal, datetime]], list[Expense]]:
    """What went into the books from the chat a moment ago, newest first: ([(item, change, when)]
    with the last change of each item, [costs typed by hand])."""
    from app.services.expenses import still_counts

    since = datetime.now(timezone.utc) - timedelta(minutes=minutes)
    rows = await session.execute(
        select(Item, StockMovement.qty_delta, StockMovement.created_at).join(Item, Item.id == StockMovement.item_id)
        .where(StockMovement.source_type == "whatsapp", StockMovement.reason == "correction", StockMovement.qty_delta != 0, StockMovement.created_at >= since)
        .order_by(StockMovement.created_at.desc())
    )
    last: dict = {}
    for item, by, at in rows:
        last.setdefault(item.id, (item, Decimal(by), at))
    costs = (await session.execute(
        select(Expense).where(still_counts(), Expense.source == "manual", Expense.receipt_id.is_(None), Expense.created_at >= since)
        .order_by(Expense.created_at.desc())
    )).scalars().all()
    return list(last.values()), list(costs)


async def typed_expenses_like(session: AsyncSession, total: Decimal, day: datetime | None) -> list[Expense]:
    """Costs typed by hand (chat or dashboard, no photo) that a nota of this total may repeat, newest first."""
    from app.services.expenses import still_counts

    if total <= 0:
        return []
    around = Expense.created_at >= datetime.now(timezone.utc) - timedelta(days=_SAME_NOTA_DAYS)
    if day is not None:
        around = Expense.occurred_at.between(day - timedelta(days=1), day + timedelta(days=_SAME_NOTA_DAYS))
    return (await session.execute(
        select(Expense).where(still_counts(), Expense.amount == total, Expense.source == "manual", Expense.receipt_id.is_(None), around)
        .order_by(Expense.created_at.desc())
    )).scalars().all()


# ── the question that waits ──────────────────────────────────────────────────


async def waiting_change(session: AsyncSession, business_id: uuid.UUID, phone: str | None, *, lock: bool = False) -> PendingConfirmation | None:
    """The one question about a change this number has not answered."""
    sender = PendingConfirmation.payload["phone"].astext
    query = (
        select(PendingConfirmation)
        .where(PendingConfirmation.business_id == business_id, PendingConfirmation.kind == KIND, true() if phone is None else sender == phone)
        .order_by(PendingConfirmation.created_at.desc()).limit(1)
    )
    return (await session.execute(query.with_for_update() if lock else query)).scalar_one_or_none()


MOST_WAITING = 15                      # one WhatsApp message holds 4096 signs, and the "Balas YA" stands at its end
_KEPT = timedelta(days=1)


@dataclass
class Parked:
    """What the open question holds now, and every change that is not in it, to be named."""
    changes: list[dict]
    same: list[dict]        # on the list already
    gone: list[dict]        # cannot be done any more
    full: list[dict]        # no room left
    old: list[dict]         # nobody answered for a day
    fixed: list[dict]       # took the place of a line they correct
    off: list[dict]         # lines taken off: the owner counted what is there already


def _again(c: dict, before: list[dict]) -> bool:
    """This very line, sent a second time?"""
    if c["type"] == "stock":
        last = next((e for e in reversed(before) if e.get("item_id") == c["item_id"]), None)
        return last is not None and (last["mode"], Decimal(last["amount"])) == (c["mode"], Decimal(c["amount"]))
    return any(
        e["type"] == "expense" and Decimal(e["amount"]) == Decimal(c["amount"]) and e.get("day") == c.get("day")
        and _words(e.get("description")) == _words(c.get("description"))
        for e in before
    )


def line_named(lines: list[dict], c: dict) -> int | None:
    """The one line that is about the same thing as `c`: the last one of this item, or the only cost
    whose name holds the other ("telur" and "telur ayam", not "telur puyuh" and "telur ayam")."""
    if c["type"] == "stock":
        return next((i for i in reversed(range(len(lines))) if lines[i].get("item_id") == c["item_id"]), None)
    mine = _words(c.get("description"))
    theirs = [(i, _words(e.get("description"))) for i, e in enumerate(lines) if e["type"] == "expense"]
    found = [i for i, words in theirs if mine and words and (mine <= words or words <= mine)]
    return found[0] if len(found) == 1 else None


# About the old figure of a cost; the YA looks again.
OF_THE_AMOUNT = ("sum", "repeats", "repeat_ids")


async def park_change(
    session: AsyncSession, business_id: uuid.UUID, phone: str | None, changes: list[dict], lang: str, sent: datetime | None = None,
) -> Parked:
    """The changes join the ones this number has not answered yet: one question lists them all, and
    a YA is about all of them. `sent`: when the message was written, if it reached us late."""
    from app.services.receipts import read_out

    now = datetime.now(timezone.utc)
    row = await waiting_change(session, business_id, phone, lock=True)
    asked = row.payload.get("read_out_at") or now.isoformat() if row else ""
    held = [{"at": asked, **c} for c in row.payload["changes"]] if row else []
    old = held if row and now - datetime.fromisoformat(asked) > _KEPT else []        # a day since it was last shown
    held, gone = await with_figures_of_now(session, [] if old else held)
    changes, lost = await with_figures_of_now(session, changes)                      # a sale while the model was thinking
    gone += lost
    same, full, fixed, off, before = [], [], [], [], list(held)
    for c in changes:
        c = {**c, "at": (sent or now).isoformat()}
        at = line_named(held, c)
        if c.pop("fixes", False) and at is not None:
            was = held[at]
            if c["type"] == "expense":
                c = {**{k: v for k, v in was.items() if k not in OF_THE_AMOUNT}, "amount": c["amount"], **{k: c[k] for k in OF_THE_AMOUNT if k in c}}
            held[at] = c
            fixed.append(c)
            continue
        if _again(c, before):
            same.append(c)
            continue
        if at is not None and c["type"] == "stock" and c["mode"] == "total" and Decimal(c["new"]) == Decimal(c["old"]):
            off += [e for e in held if e.get("item_id") == c["item_id"]]
            held = [e for e in held if e.get("item_id") != c["item_id"]]
            continue
        if len(held) >= MOST_WAITING:
            full.append(c)
            continue
        if at is not None and c["type"] == "stock":            # on top of what the list already makes of this item
            by, amount = c["mode"], Decimal(c["amount"])
            new = amount if by == "total" else Decimal(held[at]["new"]) + (amount if by == "added" else -amount)
            c.update(old=held[at]["new"], new=str(new))
            if new < 0 or new == Decimal(held[at]["new"]):
                (gone if new < 0 else same).append(c)
                continue
        held.append(c)
    if fixed:
        held, lost = await with_figures_of_now(session, held)
        gone += lost
    if not held:
        if row is not None:
            await session.delete(row)
        return Parked([], same, gone, full, old, fixed, off)
    if row is None:
        row = PendingConfirmation(business_id=business_id, kind=KIND, payload={"phone": phone}, expires_at=now)
        session.add(row)
    read_out(row, changes=held, lang=lang)
    await session.flush()
    return Parked(held, same, gone, full, old, fixed, off)


async def write_changes(session: AsyncSession, business: Business, changes: list[dict]) -> tuple[list[tuple[dict, str, dict]], list[dict]]:
    """After the YA: ([(change, tool name, facts)] of what was written, the changes whose figures are
    no longer true). Every change on one item goes or stays together."""
    from app.services.expenses import record_expense
    from app.services.stock import set_absolute_stock

    stock = [c for c in changes if c["type"] == "stock"]
    await _locked_items(session, stock)                        # all at once and in order, so two answers never wait for each other
    new_stock: dict[int, Decimal] = {}
    for item_id in dict.fromkeys(c["item_id"] for c in stock):
        mine = [c for c in stock if c["item_id"] == item_id]
        for c, (_, new) in zip(mine, await settle(session, mine) or ()):
            new_stock[id(c)] = new
    out, left = [], []
    for c in changes:
        if c["type"] == "stock":
            if id(c) not in new_stock:
                left.append(c)
                continue
            item, new = await session.get(Item, uuid.UUID(c["item_id"])), new_stock[id(c)]
            old = Decimal(item.current_stock)
            await set_absolute_stock(session, item, new, reason="correction", source_type="whatsapp", now=datetime.now(timezone.utc))
            out.append((c, "correct_stock", {"ok": True, "item": item.name, "unit": item.unit, "old_stock": float(old), "new_stock": float(new),
                                             "reorder_threshold": float(item.reorder_threshold) if item.reorder_threshold is not None else None}))
        else:
            at = c.get("occurred_at") or c.get("at")           # typed before midnight, answered after it: the day it was typed
            e = await record_expense(session, business.id, amount=Decimal(c["amount"]), category=c.get("category"),
                                     description=c.get("description"), source="manual", occurred_at=datetime.fromisoformat(at) if at else None)
            out.append((c, "record_expense", {"ok": True, "amount": float(e.amount), "category": e.category, "description": e.description}))
    return out, left
