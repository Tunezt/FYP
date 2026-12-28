"""Kitchen display (roadmap M11-T2, svc-4): tickets, states, per-line progress.

What the kitchen has to make is a ticket, from the moment it is told to make it:

* **A paid order** — a till sale, a settled QR order, or an addition to a paid
  order — is one ticket. Its lines are its `order_lines`.
* **A table's bill** (bill-1) is made before it is paid: every send is a ticket
  of its own, marked unpaid until the bill is settled, exactly like its paper
  slip. Its lines come from the bill's `cart`, before *and* after payment, so
  paying neither brings a ticket back nor starts it over. What was not sent (a
  draft, a QR order nobody confirmed, a takeaway waiting for its money) is not
  a ticket.

A ticket's state is the latest of its rows in `kitchen_events`:

    new ──→ preparing ──→ ready ──→ done
    Baru    Disiapkan     Siap diambil   Diserahkan

`new` is the absence of rows. States only move forward; a repeat of the
current state is a no-op (a double tap is not an error). Nothing is updated:
every change appends a row with who made it and when, so the history is the
data. The board is the tickets of the last BOARD_WINDOW_HOURS whose latest
state is not `done` — a ticket nobody handed over does not haunt tomorrow.

* **Line progress.** Ticking a line on a `new` ticket starts it. Once any line
  has been ticked, `ready` is refused while a line is unfinished — "ready"
  means the whole ticket is made. A ticket nobody ticked line by line can still
  be called ready as a whole; calling it ready completes every line. A paid
  order's ticks are rows in `kitchen_line_events`; a bill has no order lines
  yet, so its ticks are kept in the cart (`made`, by line uid).
* **The expected state.** A device sends the state it is looking at. If another
  device moved the ticket in between, the move is refused with the current
  state instead of silently skipping a step — two tablets tapping "Siap" and
  "Diserahkan" on a ticket they both saw as `preparing` cannot hand over an
  order nobody called. With an expected state the move must also be exactly
  one step, so there is no shortcut from `new` to `done`.
* **Cancellations the cooks need to see.** A ticket whose order is voided,
  refunded or (a bill) cancelled before it was handed over leaves the board and
  reappears in `cancellations()` with who did it and why, until somebody in the
  kitchen acknowledges it. One item taken off a bill does the same for that
  item alone, while the rest of its ticket carries on. Acknowledging appends
  `done`.

Several tickets can belong to one bill, and a kitchen tablet knows a ticket by
one id. That id is the order's own with the ticket's number folded into its
last bits (`_ticket_id`), so the first send of a bill and every ordinary order
keep the order's id, and a tablet with an older page open keeps working. The
events of a bill's tickets carry an id made from the ticket and the state.

A sale typed in from paper afterwards (M15-T10) is never a ticket: it was made
and handed over while the tablet was down. It is neither on the board nor, when
the owner corrects it, a cancellation to stop for.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import and_, func, select, union_all
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import OPEN
from app.models import (
    Approval, Item, ItemVariant, KitchenEvent, KitchenLineEvent, Order, OrderLine, OrderLineModifier, PromoApplication,
    Staff,
)
from app.models.models import in_entry_order
from app.services.service_numbers import service_label
from app.services.tickets import ticket_code

STATES = ("new", "preparing", "ready", "done")
TRANSITIONS = {
    "new": {"preparing", "ready", "done"},
    "preparing": {"ready", "done"},
    "ready": {"done"},
    "done": set(),
}
NEXT_STEP = {"new": "preparing", "preparing": "ready", "ready": "done"}
STATE_LABEL_ID = {"new": "baru", "preparing": "sedang disiapkan", "ready": "siap diambil", "done": "sudah diserahkan"}
BOARD_WINDOW_HOURS = 12
# How long ago a bill that is cancelled today can have been opened. Orders are
# found by when they were sold, and a bill that was never paid keeps the time
# it was opened: without a limit every question reads all that was ever sold.
BILL_OPEN_DAYS = 31
HISTORY_LIMIT = 30
# Rung up as it happened. The rest was typed in from paper after the fact.
RUNG_UP = Order.entry_source != "manual_backdated"

# A bill's tickets, by number: send n is n - 1, the k-th cancelled item is
# _VOID + k, and what a promo added when the bill was paid is _BONUS.
_VOID = 1024
_BONUS = 4095
_KEY_BITS = 4095


class KitchenInvalid(Exception):
    """code: not_found · not_paid (nor sent) · cancelled · line_cancelled ·
    transition · conflict (another device moved it) · lines_pending (with how
    many) · line_not_found · closed (the ticket is past the point where lines
    change)."""

    def __init__(self, code: str, current: str | None = None, wanted: str | None = None, pending: int = 0):
        self.code, self.current, self.wanted, self.pending = code, current, wanted, pending


@dataclass
class KitchenLine:
    name: str
    quantity: Decimal
    modifiers: list[str] = field(default_factory=list)
    notes: str | None = None
    line_id: uuid.UUID | None = None
    item_name: str = ""
    size: str | None = None
    done: bool = False


@dataclass
class KitchenTicket:
    order_id: uuid.UUID              # the ticket's id; the order's own except for a bill's later sends
    code: str
    source: str
    order_type: str
    table_label: str | None
    guest_name: str | None
    note: str | None
    delivery_address: str | None
    sold_at: datetime                # when the kitchen got it: paid, or sent (a bill)
    state: str
    state_since: datetime | None
    lines: list[KitchenLine] = field(default_factory=list)
    parent_code: str | None = None   # svc-3: "Tambahan untuk #1234"
    order_no: str = ""               # prt-1
    batch_no: int = 0
    status: str = "completed"        # svc-4: voided / refunded for a cancellation notice
    reversal_reason: str | None = None
    reversed_by: str | None = None
    reversed_at: datetime | None = None
    state_by: str | None = None
    paid: bool = True
    bill_id: uuid.UUID | None = None
    item_only: bool = False          # a notice about one item; the rest of the order stands


@dataclass
class _Part:
    """One ticket before its lines and names are looked up."""

    order: Order
    at: datetime
    key: int | None = None           # None: a paid order, whole, from its order_lines
    cart_lines: list[dict] = field(default_factory=list)
    void: dict | None = None         # the one cancelled item this notice is about
    state: str = "new"
    since: datetime | None = None
    staff_id: uuid.UUID | None = None

    @property
    def cancelled(self) -> bool:
        return self.void is not None or self.order.status in ("voided", "refunded")


def order_code(order: Order) -> str:
    """What the kitchen shouts: the e-menu code for a guest's ticket, the
    receipt's short number for a till sale."""
    return ticket_code(order.id) if order.source == "menu" else f"#{str(order.id)[-4:].upper()}"


def _ticket_id(order_id: uuid.UUID, key: int | None) -> uuid.UUID:
    return uuid.UUID(int=order_id.int ^ (key or 0))


def _event_id(order_id: uuid.UUID, key: int, state: str) -> uuid.UUID:
    return uuid.uuid5(order_id, f"kitchen:{key}:{state}")


def _cart_line_id(order_id: uuid.UUID, uid: str) -> uuid.UUID:
    return uuid.uuid5(order_id, f"line:{uid}")


def _batches(order: Order) -> list[dict]:
    return list((order.cart or {}).get("batches", []))


async def _order_lines(session: AsyncSession, orders: list[Order]) -> dict[uuid.UUID, list[KitchenLine]]:
    """The positive lines of paid orders as they were entered, every choice
    written out. A cook reading a ticket twice, or its slip, sees one list."""
    if not orders:
        return {}
    rows = (await session.execute(
        select(OrderLine, Item.name, ItemVariant).join(Item, Item.id == OrderLine.item_id)
        .outerjoin(ItemVariant, ItemVariant.id == OrderLine.variant_id)
        .where(OrderLine.order_id.in_([o.id for o in orders]), OrderLine.quantity > 0).order_by(*in_entry_order(OrderLine))
    )).all()
    if not rows:
        return {}
    mods: dict[uuid.UUID, list[str]] = {}
    for m in (await session.execute(
        select(OrderLineModifier).where(OrderLineModifier.order_line_id.in_([l.id for l, _, _ in rows]))
        .order_by(*in_entry_order(OrderLineModifier))
    )).scalars():
        mods.setdefault(m.order_line_id, []).append(m.name)
    sizes = dict((await session.execute(
        select(ItemVariant.item_id, func.count(ItemVariant.id)).where(ItemVariant.item_id.in_({l.item_id for l, _, _ in rows}))
        .group_by(ItemVariant.item_id)
    )).all())
    out: dict[uuid.UUID, list[KitchenLine]] = {}
    for l, item_name, variant in rows:
        # The size the customer chose is written out whenever the product has
        # sizes — "Standar" included (svc-4). A product with one size has
        # nothing to read.
        size = variant.name if variant is not None and (not variant.is_default or sizes.get(l.item_id, 0) > 1) else None
        out.setdefault(l.order_id, []).append(KitchenLine(
            name=f"{item_name} · {size}" if size else item_name, quantity=Decimal(l.quantity), modifiers=mods.get(l.id, []),
            notes=l.notes, line_id=l.id, item_name=item_name, size=size,
        ))
    return out


async def _lines_of(session: AsyncSession, order: Order) -> list[KitchenLine]:
    return (await _order_lines(session, [order])).get(order.id, [])


async def _ticks(session: AsyncSession, order_ids: list[uuid.UUID]) -> dict[uuid.UUID, dict[uuid.UUID, bool]]:
    """Per paid order, the lines somebody ever ticked and whether they are ticked now."""
    out: dict[uuid.UUID, dict[uuid.UUID, bool]] = {}
    if order_ids:
        for ev in (await session.execute(
            select(KitchenLineEvent).where(KitchenLineEvent.order_id.in_(order_ids))
            .order_by(KitchenLineEvent.created_at, KitchenLineEvent.id)
        )).scalars():
            out.setdefault(ev.order_id, {})[ev.order_line_id] = ev.done
    return out


async def _parts_of(session: AsyncSession, orders: list[Order]) -> list[_Part]:
    """Every ticket and cancellation notice these orders ever were, with its state."""
    if not orders:
        return []
    events: dict[uuid.UUID, list[KitchenEvent]] = {}
    for ev in (await session.execute(
        select(KitchenEvent).where(KitchenEvent.order_id.in_([o.id for o in orders])).order_by(KitchenEvent.created_at, KitchenEvent.id)
    )).scalars():
        events.setdefault(ev.order_id, []).append(ev)
    # A free item from a promo goes out with the send that earned it (`free` in
    # the cart). One that was only added while the bill was being paid is in no
    # send, so it is a ticket of its own.
    settled = [o.id for o in orders if _batches(o) and o.status != "open" and not o.cart.keys() & {"cancelled", "free"}]
    with_bonus = set((await session.execute(
        select(PromoApplication.order_id).where(PromoApplication.order_id.in_(settled), PromoApplication.bonus_quantity > 0)
    )).scalars()) if settled else set()
    out: list[_Part] = []
    for o in orders:
        mine = events.get(o.id, [])
        if not _batches(o):
            if o.status == "open" or "cancelled" in (o.cart or {}):
                continue             # never paid and never sent: the kitchen has not heard of it
            part = _Part(order=o, at=o.sold_at)
            if mine:
                part.state, part.since, part.staff_id = mine[-1].state, mine[-1].created_at, mine[-1].staff_id
            out.append(part)
            continue
        parts = [_Part(order=o, key=b["n"] - 1, at=datetime.fromisoformat(b["at"])) for b in _batches(o)]
        voids = list(o.cart.get("voids", []))
        notices = [
            _Part(order=o, key=_VOID + k, at=datetime.fromisoformat(v["at"]), void=v,
                  cart_lines=[v] + [f for f in _free(o, "free_cancelled") if f["at"] == v["at"]]) for k, v in enumerate(voids)
        ]
        bonus = [_Part(order=o, key=_BONUS, at=o.sold_at)] if o.id in with_bonus else []
        known = {_event_id(o.id, p.key, s): p for p in parts + notices + bonus for s in STATES}
        for ev in mine:
            # Rows from before a send was a ticket spoke for the whole bill as it then stood.
            for p in [known[ev.id]] if ev.id in known else [p for p in parts + notices + bonus if p.at <= ev.created_at]:
                p.state, p.since, p.staff_id = ev.state, ev.created_at, ev.staff_id
        for p in parts:
            p.cart_lines = [l for l in o.cart.get("lines", []) + _free(o, "free") if l.get("sent_batch") == p.key + 1]
            for v in voids:
                if v["sent_batch"] == p.key + 1 and _handed_over(p, v):
                    # It was on the tray: the history keeps saying so.
                    same = next((l for l in p.cart_lines if l["uid"] == v["uid"]), None)
                    p.cart_lines = [l for l in p.cart_lines if l is not same] + [
                        {**(same or v), "quantity": str(Decimal(v["quantity"]) + (Decimal(same["quantity"]) if same else 0))}
                    ]
        sends = {p.key + 1: p for p in parts}
        out += [p for p in parts if p.cart_lines]
        out += [p for p in notices if p.void["sent_batch"] in sends and not _handed_over(sends[p.void["sent_batch"]], p.void)]
        out += bonus
    return out


def _free(order: Order, key: str) -> list[dict]:
    """The bill's free items (`free`, `free_cancelled`), named so that they can be ticked."""
    return [{**f, "uid": f"free:{f['promo']}:{f['item_id']}:{f['sent_batch']}"} for f in order.cart.get(key, [])]


def _handed_over(part: _Part, void: dict) -> bool:
    """The item was taken off the bill after its ticket had left the kitchen."""
    return part.state == "done" and part.since <= datetime.fromisoformat(void["at"])


async def _views(session: AsyncSession, parts: list[_Part]) -> list[KitchenTicket]:
    whole = [p.order for p in parts if p.key is None]
    bonus = [p.order for p in parts if p.key == _BONUS]
    lines_by = await _order_lines(session, whole + bonus)
    ticks = await _ticks(session, [o.id for o in whole])
    free = set((await session.execute(
        select(PromoApplication.order_line_id)
        .where(PromoApplication.order_id.in_([o.id for o in bonus]), PromoApplication.bonus_quantity > 0)
    )).scalars()) if bonus else set()
    reversed_ids = {p.order.id for p in parts if p.void is None and p.order.status in ("voided", "refunded")}
    reversals: dict[uuid.UUID, Approval] = {}
    if reversed_ids:
        for a in (await session.execute(
            select(Approval).where(Approval.order_id.in_(reversed_ids), Approval.action.in_(("void", "refund"))).order_by(Approval.created_at)
        )).scalars():
            reversals[a.order_id] = a
    parent_ids = {p.order.parent_order_id for p in parts} - {None}
    parents = {o.id: o for o in (await session.execute(select(Order).where(Order.id.in_(parent_ids)))).scalars()} if parent_ids else {}
    staff = dict((await session.execute(select(Staff.id, Staff.name))).all()) if parts else {}
    out: list[KitchenTicket] = []
    for p in parts:
        o, cart = p.order, p.order.cart or {}
        made = cart.get("made", {})
        if p.key is None:
            lines = lines_by.get(o.id, [])
            done_of = ticks.get(o.id, {})
        elif p.key == _BONUS:
            lines = [l for l in lines_by.get(o.id, []) if l.line_id in free]
            done_of = {l.line_id: made.get(str(l.line_id), False) for l in lines}
        else:
            lines = [_cart_line(o.id, l) for l in p.cart_lines]
            done_of = {_cart_line_id(o.id, l["uid"]): made.get(l["uid"], False) for l in p.cart_lines}
        for l in lines:
            l.done = p.state in ("ready", "done") or done_of.get(l.line_id, False)
        if not lines:
            continue
        parent = parents.get(o.parent_order_id)
        view = KitchenTicket(
            order_id=_ticket_id(o.id, p.key), bill_id=o.id, code=order_code(o), source=o.source, order_type=o.order_type,
            table_label=o.table_label, guest_name=o.guest_name, note=cart.get("note") if p.void is None else None,
            delivery_address=o.delivery_address, sold_at=p.at, state=p.state, state_since=p.since, lines=lines,
            parent_code=order_code(parent) if parent is not None else None, order_no=service_label(o),
            batch_no=_batch_no(p), state_by=staff.get(p.staff_id),
            # `status` says whether the ticket still stands; an unpaid one does.
            status="voided" if p.void is not None else "completed" if o.status == "open" else o.status,
            paid=o.status != "open" and "cancelled" not in cart, item_only=p.void is not None,
        )
        if p.cancelled:
            gone = p.void or cart.get("cancelled")
            if gone is not None:
                view.reversal_reason, view.reversed_at = gone["reason"], datetime.fromisoformat(gone["at"])
                view.reversed_by = staff.get(uuid.UUID(gone["staff_id"])) if gone.get("staff_id") else None
            elif (a := reversals.get(o.id)) is not None:
                view.reversal_reason, view.reversed_at = a.note, a.created_at
                view.reversed_by = staff.get(a.approved_by)
        out.append(view)
    return out


def _batch_no(part: _Part) -> int:
    """As the paper says it: 0 for the first send, then "Tambahan"."""
    if part.void is not None:
        return part.void["sent_batch"] - 1
    if part.key == _BONUS:
        return len(_batches(part.order))
    return part.key if part.key is not None else part.order.batch_no or 0


def _cart_line(order_id: uuid.UUID, line: dict) -> KitchenLine:
    name, size = line["item_name"], line.get("variant_name")
    return KitchenLine(
        name=f"{name} · {size}" if size else name, quantity=Decimal(line["quantity"]), modifiers=list(line.get("modifier_names", [])),
        notes=line.get("notes"), line_id=_cart_line_id(order_id, line["uid"]), item_name=name, size=size,
    )


async def _recent(session: AsyncSession, now: datetime | None, handed_over: bool = False) -> tuple[list[_Part], list[_Part]]:
    """What reached the kitchen (or was taken back) in the last BOARD_WINDOW_HOURS
    and is not finished with, oldest first; and, when asked for, what left the
    pass in that time, newest first. Every arm has a bound an index knows, and
    is looked up by itself: one `or` over all of them reads the whole table, and
    so can a join with what they found."""
    moment = now or datetime.now(timezone.utc)
    window = timedelta(hours=BOARD_WINDOW_HOURS)
    since = moment - window
    arms = [
        and_(Order.status == OPEN, Order.cart.has_key("batches")),
        and_(Order.status != OPEN, Order.sold_at >= since, Order.sold_at <= moment + timedelta(minutes=5)),
        # A cancelled bill keeps the time it was opened, which can be long before.
        and_(Order.status == "voided", Order.sold_at >= since - timedelta(days=BILL_OPEN_DAYS), Order.sold_at < since,
             Order.cart["cancelled"]["at"].astext >= since.isoformat()),
    ]
    if handed_over:
        # Sold before the window, handed over in it.
        arms.append(and_(
            Order.status != OPEN, Order.sold_at >= since - window, Order.sold_at < since,
            select(KitchenEvent.id).where(KitchenEvent.order_id == Order.id, KitchenEvent.state == "done", KitchenEvent.created_at >= since).exists(),
        ))
    found = (await session.execute(union_all(*[select(Order.id).where(RUNG_UP, arm) for arm in arms]))).scalars().all()
    orders = (await session.execute(select(Order).where(Order.id.in_(found)))).scalars().all() if found else []
    parts = await _parts_of(session, list(orders))
    waiting = sorted((p for p in parts if p.state != "done" and p.at >= since), key=lambda p: (p.at, p.order.id, p.key or 0))
    left = sorted((p for p in parts if p.state == "done" and p.since >= since), key=lambda p: (p.since, p.order.id, p.key or 0), reverse=True)
    return waiting, left


async def board(session: AsyncSession, now: datetime | None = None) -> list[KitchenTicket]:
    """What still has to be made or handed over, oldest first."""
    return await _views(session, [p for p in (await _recent(session, now))[0] if not p.cancelled])


async def cancellations(session: AsyncSession, now: datetime | None = None) -> list[KitchenTicket]:
    """What was taken back before anyone in the kitchen handed it over or
    acknowledged the change: the cooks must see why a ticket went away."""
    return await _views(session, [p for p in (await _recent(session, now))[0] if p.cancelled])


async def history(session: AsyncSession, now: datetime | None = None, limit: int = HISTORY_LIMIT) -> list[KitchenTicket]:
    """What left the pass recently, newest handover first — for "did table 4
    get their toastie?"."""
    return await _views(session, (await _recent(session, now, handed_over=True))[1][:limit])


async def screen(session: AsyncSession, now: datetime | None = None) -> tuple[list[KitchenTicket], list[KitchenTicket], list[KitchenTicket]]:
    """`board`, `cancellations` and `history` from one reading, so that the
    three can never contradict each other."""
    waiting, left = await _recent(session, now, handed_over=True)
    views = await _views(session, waiting + left[:HISTORY_LIMIT])
    open_, over = [v for v in views if v.state != "done"], [v for v in views if v.state == "done"]
    return [v for v in open_ if v.status == "completed"], [v for v in open_ if v.status != "completed"], over


async def current_state(session: AsyncSession, order_id: uuid.UUID) -> tuple[str, datetime | None]:
    """Where a whole order is, for the guest who ordered it: a bill is ready
    when its last send is, and being made as soon as its first one is."""
    order = await session.get(Order, order_id)
    parts = [p for p in await _parts_of(session, [order]) if p.void is None] if order is not None else []
    if not parts:
        return "new", None
    last = max((p.since for p in parts if p.since is not None), default=None)
    state = min((p.state for p in parts), key=STATES.index)
    return ("preparing" if state == "new" and last is not None else state), last


async def _find(session: AsyncSession, ticket_id: uuid.UUID) -> tuple[Order, _Part]:
    """A ticket by the id its tablet knows, with its order's row locked."""
    order = (await session.execute(
        select(Order).where(Order.id.between(uuid.UUID(int=ticket_id.int & ~_KEY_BITS), uuid.UUID(int=ticket_id.int | _KEY_BITS)))
        .with_for_update().execution_options(populate_existing=True)
    )).scalar_one_or_none()
    if order is None:
        raise KitchenInvalid("not_found")
    parts = await _parts_of(session, [order])
    part = next((p for p in parts if _ticket_id(order.id, p.key) == ticket_id), None)
    if part is None:
        key = ticket_id.int ^ order.id.int
        if "cancelled" in (order.cart or {}) or key < len(_batches(order)):
            raise KitchenInvalid("cancelled")       # the bill, or everything that was in this send
        if not parts and ticket_id == order.id:
            raise KitchenInvalid("not_paid", current=order.status)
        raise KitchenInvalid("not_found")
    return order, part


async def _view(session: AsyncSession, part: _Part) -> KitchenTicket:
    views = await _views(session, [part])
    if not views:
        raise KitchenInvalid("not_paid", current=part.order.status)
    return views[0]


async def _append(session: AsyncSession, part: _Part, state: str, staff_id: uuid.UUID | None, at: datetime) -> None:
    event = KitchenEvent(business_id=part.order.business_id, order_id=part.order.id, state=state, staff_id=staff_id, created_at=at)
    if part.key is not None:
        event.id = _event_id(part.order.id, part.key, state)
    session.add(event)
    await session.flush()
    part.state, part.since, part.staff_id = state, at, staff_id


async def set_state(
    session: AsyncSession, *, business_id: uuid.UUID, order_id: uuid.UUID, state: str, staff_id: uuid.UUID | None,
    now: datetime | None = None, expected: str | None = None,
) -> KitchenTicket:
    """Move a ticket forward. Appends one event; never rewrites one.

    `expected` (svc-4) is the state the device was showing. When it is given
    the move must be exactly the next step from it, and it is refused with
    `conflict` if the ticket is no longer there — unless it already reached the
    wanted state, which is the same tap arriving twice."""
    if state not in STATES:
        raise KitchenInvalid("transition", wanted=state)
    order, part = await _find(session, order_id)
    view = await _view(session, part)
    if part.cancelled and state != "done":   # `done` acknowledges a cancellation: the cooks have seen it, clear it
        raise KitchenInvalid("cancelled")
    if state == part.state:
        return view
    if expected is not None:
        if part.state != expected:
            raise KitchenInvalid("conflict", current=part.state, wanted=state)
        if not part.cancelled and NEXT_STEP.get(part.state) != state:
            raise KitchenInvalid("transition", current=part.state, wanted=state)
    if state not in TRANSITIONS[part.state]:
        raise KitchenInvalid("transition", current=part.state, wanted=state)
    if state == "ready":
        pending = [l for l in view.lines if not l.done]
        if pending and await _ever_ticked(session, part, view):
            raise KitchenInvalid("lines_pending", current=part.state, wanted=state, pending=len(pending))
    await _append(session, part, state, staff_id, now or datetime.now(timezone.utc))
    return await _view(session, part)


async def _ever_ticked(session: AsyncSession, part: _Part, view: KitchenTicket) -> bool:
    if part.key is None:
        return bool(await _ticks(session, [part.order.id]))
    made = (part.order.cart or {}).get("made", {})
    return any(_uid_of(part, l) in made for l in view.lines)


def _uid_of(part: _Part, line: KitchenLine) -> str:
    """The name a line's tick goes by in the cart."""
    return next((l["uid"] for l in part.cart_lines if _cart_line_id(part.order.id, l["uid"]) == line.line_id), str(line.line_id))


async def set_line_done(
    session: AsyncSession, *, business_id: uuid.UUID, order_id: uuid.UUID, line_id: uuid.UUID, done: bool,
    staff_id: uuid.UUID | None, now: datetime | None = None,
) -> KitchenTicket:
    """Tick (or untick) one line. Ticking a line on a `new` ticket starts it;
    lines are fixed once the ticket is ready."""
    order, part = await _find(session, order_id)
    if part.cancelled:
        raise KitchenInvalid("cancelled")
    line = next((l for l in (await _view(session, part)).lines if l.line_id == line_id), None)
    if line is None:
        gone = any(_cart_line_id(order.id, v["uid"]) == line_id for v in (order.cart or {}).get("voids", []))
        raise KitchenInvalid("line_cancelled" if gone else "line_not_found")
    if part.state in ("ready", "done"):
        raise KitchenInvalid("closed", current=part.state)
    if line.done != done:
        moment = now or datetime.now(timezone.utc)
        if part.state == "new" and done:
            await _append(session, part, "preparing", staff_id, moment)
        if part.key is None:
            session.add(KitchenLineEvent(business_id=business_id, order_id=order.id, order_line_id=line_id, done=done,
                                         staff_id=staff_id, created_at=moment))
        else:
            # Not a new version of the bill: `rev` stays, so the cashier's open page stays good.
            order.cart = {**order.cart, "made": {**order.cart.get("made", {}), _uid_of(part, line): done}}
        await session.flush()
    return await _view(session, part)
