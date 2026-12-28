"""The stock ledger write helper (roadmap M2-T2).

Every change to `items.current_stock`, wherever it originates, writes exactly one
`stock_movements` row through `record_movement` **in the same transaction** — the
caller's session, flushed but never committed here. `items.current_stock` stays
the concurrency guard (the atomic conditional UPDATE in services/sales.py and the
`check (current_stock >= 0)` constraint); the movement row is written alongside
it, never instead of it. SUM(qty_delta) per item must always equal
`items.current_stock` (the M2-T3 invariant).

Reasons (enum `stock_movement_reason`):
  sale / sale_void / refund   selling and its reversals
  purchase                    goods coming in (receipt photo, goods receipt)
  waste                       stock thrown away
  production_in / _out        recipe output / inputs (M4)
  opname                      an absolute count replacing the running figure
                              (stock book photo, Excel import, dashboard edit)
  correction                  an owner-declared fix ("stok kopi sebenarnya 12")

`unit_cost` is the cost per unit at the moment of the movement when the caller
knows it (a purchase price, a sale's cost snapshot). Callers that do not know it
pass None. Never a guess.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import ROUND_HALF_UP, Decimal

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from app.core.db import as_rows, insert_rows
from app.models import Item, ItemVariant, Promo, RecipeLine, StockMovement

MONEY = Decimal("0.01")
QTY = Decimal("0.001")


def moving_average(on_hand: Decimal, old_cost: Decimal, qty_in: Decimal, unit_cost: Decimal) -> Decimal:
    """Weighted average cost after receiving `qty_in` at `unit_cost` on top of
    `on_hand` units carried at `old_cost`. Stock at or below zero (or an item
    that never had a cost) simply takes the new price. Exact Decimal, rounded
    half-up to rupiah cents."""
    on_hand = max(Decimal(on_hand), Decimal(0))
    if on_hand == 0 or old_cost <= 0:
        return Decimal(unit_cost).quantize(MONEY, rounding=ROUND_HALF_UP)
    total = on_hand * Decimal(old_cost) + Decimal(qty_in) * Decimal(unit_cost)
    return (total / (on_hand + Decimal(qty_in))).quantize(MONEY, rounding=ROUND_HALF_UP)


def movement(
    *,
    business_id: uuid.UUID,
    item_id: uuid.UUID,
    qty_delta: Decimal,
    reason: str,
    source_type: str | None = None,
    source_id: uuid.UUID | None = None,
    unit_cost: Decimal | None = None,
    staff_id: uuid.UUID | None = None,
    created_at: datetime | None = None,
) -> StockMovement:
    """One ledger row, for a caller that writes many at once. It brings its own id:
    rows without one are sent to the database one by one."""
    row = StockMovement(
        id=uuid.uuid4(),
        business_id=business_id,
        item_id=item_id,
        qty_delta=Decimal(qty_delta),
        reason=reason,
        source_type=source_type,
        source_id=source_id,
        unit_cost=None if unit_cost is None else Decimal(unit_cost),
        staff_id=staff_id,
    )
    if created_at is not None:
        row.created_at = created_at
    return row


async def record_movement(session: AsyncSession, *, item_id: uuid.UUID, **about) -> StockMovement:
    """Append one ledger row; `about` is the rest of `movement`. A zero delta is
    still recorded when the caller asks for it (an opname that confirms the count
    is real history), so this never silently drops a call."""
    row = movement(item_id=item_id, **about)
    session.add(row)
    await session.flush()
    if row.qty_delta > 0:
        # Stock came in, by whatever way: the warnings it answers are over.
        from app.services.velocity import close_what_is_over

        item = await session.get(Item, item_id)
        await session.refresh(item, ["current_stock"])       # a refund raises it in the database only
        await close_what_is_over(session, item, datetime.now(timezone.utc), restocked=True)
    return row


async def _hold(session: AsyncSession, which) -> dict[uuid.UUID, Item]:
    return {item.id: item for item in (await session.execute(
        select(Item).where(which).order_by(Item.id).with_for_update(key_share=True).execution_options(populate_existing=True)
    )).scalars()}


async def hold_stock(session: AsyncSession, item_ids: list[uuid.UUID]) -> HeldStock:
    """Take these items, what a promo gives with them and what the recipes of all
    of those use, always in the same order.
    Two tills selling the same two dishes the other way round would otherwise
    each wait for the other, and the database throws one sale away. Everything
    that changes more than one item takes them in this order (`write_stock` too),
    before its first journal entry: a sale also takes stock first and the journal
    after it."""
    gifts = select(func.coalesce(Promo.bonus_item_id, Promo.item_id)).where(Promo.kind == "bonus_item", Promo.item_id.in_(item_ids))
    used = (
        select(RecipeLine.component_item_id).join(ItemVariant, ItemVariant.id == RecipeLine.variant_id)
        .where(ItemVariant.item_id.in_(item_ids) | ItemVariant.item_id.in_(gifts), RecipeLine.is_active.is_(True))
    )
    return HeldStock(session, await _hold(session, Item.id.in_(item_ids) | Item.id.in_(gifts) | Item.id.in_(used)))


class HeldStock:
    """The items a sale (or its cancellation) holds and what is left of each while
    its lines are gone through. Nobody else can change them until it is done, so
    it is reckoned here and written in one statement, however many lines there are."""

    def __init__(self, session: AsyncSession, items: dict[uuid.UUID, Item]):
        self.session, self.items = session, items
        self.left = {i: Decimal(item.current_stock) for i, item in items.items()}
        self.before = dict(self.left)
        self._changed: set[uuid.UUID] = set()

    @classmethod
    async def of(cls, session: AsyncSession, item_ids) -> "HeldStock":
        """In the order of `hold_stock`; the caller names the recipes' items too."""
        return cls(session, await _hold(session, Item.id.in_(list(item_ids))))

    async def _have(self, item_id: uuid.UUID) -> Decimal:
        if item_id not in self.left:        # a promo or a recipe that is no longer on today's menu
            for i, item in (await _hold(self.session, Item.id == item_id)).items():
                self.items[i], self.left[i], self.before[i] = item, Decimal(item.current_stock), Decimal(item.current_stock)
        return self.left[item_id]

    async def take(self, item_id: uuid.UUID, quantity: Decimal) -> Decimal | None:
        """What is left after taking `quantity`; None when there is not that much, and then nothing is taken."""
        have = await self._have(item_id)
        if have < quantity:
            return None
        self.left[item_id] = (have - quantity).quantize(QTY, rounding=ROUND_HALF_UP)
        self._changed.add(item_id)
        return self.left[item_id]

    async def take_what_is_there(self, item_id: uuid.UUID, quantity: Decimal) -> tuple[Decimal, Decimal]:
        """A free item is on the table already, so its sale is never refused: the
        books give what they still hold. Returns (taken, left)."""
        taken = min(await self._have(item_id), quantity)
        return taken, await self.take(item_id, taken)

    async def put_back(self, item_id: uuid.UUID, quantity: Decimal) -> Decimal:
        self.left[item_id] = (await self._have(item_id) + quantity).quantize(QTY, rounding=ROUND_HALF_UP)
        self._changed.add(item_id)
        return self.left[item_id]

    async def write(self) -> None:
        if not self._changed:
            return
        items = Item.__table__
        new = as_rows(Item, [{"id": i, "current_stock": self.left[i]} for i in sorted(self._changed)]).subquery()
        await self.session.execute(
            update(items).where(items.c.id == new.c.id).values(current_stock=new.c.current_stock, updated_at=func.now()))
        for i in self._changed:
            set_committed_value(self.items[i], "current_stock", self.left[i])
        self._changed.clear()


@dataclass
class StockChange:
    """What has to happen to one item in `write_stock`: a `count` replaces the
    running figure, `add` comes on top of it, neither leaves the stock alone.
    `fields`: other columns of the item, written with it."""

    item: Item
    count: Decimal | None = None
    add: Decimal | None = None
    unit_cost: Decimal | None = None
    source_id: uuid.UUID | None = None
    fields: dict = field(default_factory=dict)
    old: Decimal = Decimal(0)     # filled in by write_stock
    new: Decimal = Decimal(0)


_WRITTEN = ("current_stock", "cost_price", "sell_price", "reorder_threshold", "uom_id", "updated_at")


async def write_stock(
    session: AsyncSession,
    changes: list[StockChange],
    *,
    reason: str,
    source_type: str | None = None,
    source_id: uuid.UUID | None = None,
    staff_id: uuid.UUID | None = None,
    now: datetime | None = None,
) -> None:
    """Change the stock of one item or of five hundred: figure, ledger row and
    books. From the first line to the caller's commit every sale of these items
    waits, and at the end every sale of the café (the journal). So it is the last
    thing a caller does, and it asks the database the same few times however
    long the list is.

    A count posts its difference at the item's average cost (StockCounted, M6-T4).
    A purchase with a known unit cost recomputes that average (roadmap M4-T5):
    what was on hand at the old average against what came in at the new price.
    `items.cost_price` is therefore "today's cost"; every sale snapshots it onto
    its line, and historical margin never reads it again."""
    if not changes:
        return
    # Read again now that they are held: writing over what was read earlier would
    # wipe out a sale made in between.
    held = {item.id: item for item in (await session.execute(
        select(Item).where(Item.id.in_({c.item.id for c in changes})).order_by(Item.id)
        .with_for_update(key_share=True).execution_options(populate_existing=True))).scalars()}
    business_id = changes[0].item.business_id
    movements: list[dict] = []
    counted: list[tuple[dict, dict]] = []
    repriced: set[uuid.UUID] = set()
    for c in changes:
        item, write = held[c.item.id], dict(c.fields)
        c.old = c.new = Decimal(item.current_stock)
        if c.count is not None:
            c.new = Decimal(c.count).quantize(QTY, rounding=ROUND_HALF_UP)
        elif c.add is not None:
            c.new = (c.old + Decimal(c.add)).quantize(QTY, rounding=ROUND_HALF_UP)
            if reason == "purchase" and c.unit_cost is not None and c.add > 0:
                write["cost_price"] = moving_average(c.old, Decimal(item.cost_price), Decimal(c.add), Decimal(c.unit_cost))
        if c.count is not None or c.add is not None:
            # A zero delta too: a count that confirms the figure is real history.
            delta, movement_id = c.new - c.old, uuid.uuid4()
            movements.append({"id": movement_id, "business_id": business_id, "item_id": item.id, "qty_delta": delta, "reason": reason,
                              "source_type": source_type, "source_id": c.source_id or source_id, "unit_cost": c.unit_cost, "staff_id": staff_id})
            value = (abs(delta) * Decimal(item.cost_price or 0)).quantize(MONEY)
            if c.count is not None and value > 0:
                counted.append(({"variance_loss" if delta < 0 else "variance_gain": value},
                                {"source_type": "stock_movement", "source_id": movement_id, "created_by": staff_id,
                                 "memo": f"selisih {reason} {item.name}: {delta:+.3f} {item.unit}"}))
        if "cost_price" in write or "sell_price" in write:
            repriced.add(item.id)
        write["current_stock"] = c.new
        if now is not None:
            write["updated_at"] = now
        for column, v in write.items():     # as saved: the one UPDATE below writes it, not the session row by row
            set_committed_value(item, column, v)

    items = Item.__table__
    new = as_rows(Item, [{column: getattr(i, column) for column in ("id", *_WRITTEN)} for i in held.values()]).subquery()
    await session.execute(update(items).where(items.c.id == new.c.id).values({column: new.c[column] for column in _WRITTEN}))
    if repriced:
        # The default variant is what a sale prices from (M4-T1): it mirrors the item.
        mirrored = (await session.execute(
            update(ItemVariant).where(ItemVariant.item_id == Item.id, ItemVariant.is_default.is_(True), Item.id.in_(repriced))
            .values(sell_price=Item.sell_price, cost_price=Item.cost_price, updated_at=func.now())
            .returning(ItemVariant).execution_options(populate_existing=True, synchronize_session=False))).scalars().all()
        for missing in repriced - {v.item_id for v in mirrored}:
            from app.services.catalog import ensure_default_variant

            await ensure_default_variant(session, held[missing])
    if movements:
        await insert_rows(session, StockMovement, movements)
        # Stock came in, by whatever way: the warnings it answers are over (as in record_movement).
        from app.services.velocity import close_what_is_over, warned_about

        came_in = [m["item_id"] for m in movements if m["qty_delta"] > 0]
        for item_id in await warned_about(session, came_in) if came_in else ():
            await close_what_is_over(session, held[item_id], datetime.now(timezone.utc), restocked=True)
    from app.services.posting import post_events

    await post_events(session, business_id, "StockCounted", counted)


async def set_absolute_stock(
    session: AsyncSession, item: Item, new_qty: Decimal, *, reason: str, unit_cost: Decimal | None = None, **about,
) -> None:
    """Replace an item's running figure with a counted one and ledger the
    difference. Used by every 'set the stock to X' path (opname, correction).
    `about`: source_type, source_id, staff_id, now."""
    await write_stock(session, [StockChange(item, count=new_qty, unit_cost=unit_cost)], reason=reason, **about)


async def add_stock(
    session: AsyncSession, item: Item, qty: Decimal, *, reason: str = "purchase", unit_cost: Decimal | None = None, **about,
) -> None:
    """Goods in: increase the running figure and ledger the same positive delta."""
    await write_stock(session, [StockChange(item, add=Decimal(qty), unit_cost=unit_cost)], reason=reason, **about)


async def open_item_stock(
    session: AsyncSession,
    item: Item,
    *,
    reason: str = "opname",
    source_type: str | None = None,
    source_id: uuid.UUID | None = None,
    unit_cost: Decimal | None = None,
    staff_id: uuid.UUID | None = None,
) -> StockMovement | None:
    """A brand-new item created with an opening quantity: ledger that opening
    balance so the item's history starts at its first known count. Returns None
    when the opening quantity is zero (nothing moved)."""
    opening = Decimal(item.current_stock or 0)
    if opening == 0:
        return None
    return await record_movement(
        session,
        business_id=item.business_id,
        item_id=item.id,
        qty_delta=opening,
        reason=reason,
        source_type=source_type,
        source_id=source_id,
        unit_cost=unit_cost,
        staff_id=staff_id,
    )
