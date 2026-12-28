"""The free item of a promo, and what happens when it is sold out.

This is the one place that decides it (`hand_out`); the guest's menu and cart,
the till, the send, the payment and the slips all ask here:

  * A free item that already went out to be made (`cart.free`) stays free. A
    discount given later, a promo that ends or a shelf that runs empty does not
    take it back. Only cancelling what earned it does.
  * One that is not there is not promised and never in the way: the order goes
    through without it, at the normal price of what was ordered, and `out`
    names it so that staff can offer something else or give a discount.
  * A bill that was sent without it (`cart.free_out`) keeps that note until it
    is paid; it is not added later by itself.

Nothing is swapped and no money is given back here. Should the owner want
that, `hand_out` is where it goes.

What is "there": the books, less what every open bill has been promised and
not yet paid, less what this bill itself ordered. An ordered item goes before a
free one, so the last one of "buy one get one" can still be bought.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field, replace
from decimal import ROUND_FLOOR, Decimal

from sqlalchemy import and_, exists, func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Item, ItemVariant, Promo, RecipeLine
from app.services.at_hand import conversions, convert
from app.services.promos import BonusLine, CartLine, PromoRule
from app.services.units import to_ledger_precision

NONE = Decimal(0)


@dataclass
class FreeItems:
    """What a bill's promos give, once the shelf has been looked at."""

    given: list[BonusLine] = field(default_factory=list)      # on the bill: what went out before, then what is new
    new: list[BonusLine] = field(default_factory=list)        # the part of it that nobody was told to make yet
    out: list[BonusLine] = field(default_factory=list)        # earned, but sold out
    earned: dict[tuple[uuid.UUID, uuid.UUID], Decimal] = field(default_factory=dict)   # by promo and item, shelf or no shelf


def stored(line: dict) -> BonusLine:
    """An entry of `cart.free` or `cart.free_out` as the calculation wants it."""
    return BonusLine(promo_id=uuid.UUID(line["promo_id"]), promo_name=line["promo_name"], item_id=uuid.UUID(line["item_id"]),
                     quantity=Decimal(line["quantity"]), unit_price=Decimal(line["unit_price"]), key=line["promo"])


def of(line: BonusLine) -> tuple[uuid.UUID, uuid.UUID]:
    return line.promo_id, line.item_id


def _together(lines: list[BonusLine]) -> list[BonusLine]:
    """Two rounds that each brought a free tea are "2 Teh" on the receipt."""
    out: dict[tuple, BonusLine] = {}
    for line in lines:
        key = (*of(line), line.unit_price)
        out[key] = replace(out[key], quantity=out[key].quantity + line.quantity) if key in out else line
    return list(out.values())


async def hand_out(
    session: AsyncSession, earned: list[BonusLine], *, lines: list[CartLine], rules: dict[str, PromoRule], cart: dict | None = None,
    order_id: uuid.UUID | None = None, stock_taken: bool = False, paper: bool = False,
) -> FreeItems:
    """`earned` is what the promo engine gives for `lines`. `stock_taken`: the sale is being written and has
    taken its ordered items already. `paper`: it happened before today, so today's shelf says nothing about it."""
    gone = [stored(f) for f in (cart or {}).get("free", [])]
    missed = [stored(f) for f in (cart or {}).get("free_out", [])]
    totals: dict[tuple, Decimal] = {}
    for b in earned:
        totals[of(b)] = totals.get(of(b), NONE) + b.quantity
    settled: dict[tuple, Decimal] = {}
    for b in gone + missed:
        settled[of(b)] = settled.get(of(b), NONE) + b.quantity
    fresh = []
    for b in earned:
        already = min(settled.get(of(b), NONE), b.quantity)
        if already:
            settled[of(b)] -= already
        if b.quantity > already:
            fresh.append(replace(b, quantity=b.quantity - already))
    new, out = [], list(missed)
    if paper:
        new = fresh
    elif fresh:
        shelf = await Shelf.look(session, but_not=order_id)
        if not stock_taken:
            for l in lines:
                await shelf.take(l.item_id, l.variant_id, l.quantity)
        for b in gone:
            await shelf.take(b.item_id, None, b.quantity)
        for b in fresh:
            there = await shelf.room(b.item_id, b.quantity, portion=rules[b.key].bonus_quantity)
            if there > 0:
                await shelf.take(b.item_id, None, there)
                new.append(replace(b, quantity=there))
            if there < b.quantity:
                out.append(replace(b, quantity=b.quantity - there))
    return FreeItems(given=_together(gone + new), new=new, out=_together(out), earned=totals)


class SoldOutSince(Exception):
    """The guest's screen still showed a free item that this order does not get any more: sold out, or
    (`sold_out` false) the promo is over or used up on the bill."""

    def __init__(self, names: list[str], sold_out: bool = True):
        self.names, self.sold_out = names, sold_out


async def as_shown(session: AsyncSession, given: list[BonusLine], out: list[BonusLine], shown: dict[uuid.UUID, Decimal] | None) -> None:
    """Before a guest's order goes: is every free item they were shown still there? None: the phone did not say."""
    now: dict[uuid.UUID, Decimal] = {}
    for b in given:
        now[b.item_id] = now.get(b.item_id, NONE) + b.quantity
    gone = {i for i, n in (shown or {}).items() if now.get(i, NONE) < n}
    if gone:
        names = (await session.execute(select(Item.name).where(Item.id.in_(gone)).order_by(Item.name))).scalars().all()
        raise SoldOutSince(list(names), sold_out=gone <= {b.item_id for b in out})


async def promise(session: AsyncSession, rules: list[PromoRule]) -> dict[str, uuid.UUID]:
    """For the menu: the free item, by rule, of every promo that cannot give it right now. One of "buy one get
    one" of the same dish needs both on the shelf."""
    giving = [r for r in rules if r.kind == "bonus_item" and r.item_id is not None]
    sold_out: dict[str, uuid.UUID] = {}
    if not giving:
        return sold_out
    shelf = await Shelf.look(session)
    for r in giving:
        bonus = r.bonus_item_id or r.item_id
        after = shelf.copy()
        await after.take(r.item_id, None, r.buy_quantity)
        if await after.room(bonus, r.bonus_quantity, portion=r.bonus_quantity) < r.bonus_quantity:
            sold_out[r.key] = bonus
    return sold_out


async def take_turn(session: AsyncSession, business_id: uuid.UUID, *, sale: bool = False, items: list[uuid.UUID] | None = None) -> None:
    """One at a time for whoever may give the last free item away. A route calls this before it takes any other
    lock, so nobody waits for this one while holding what its owner needs. A sale (`sale`) only queues in a café
    that gives something away, and a fresh one (`items`) only when one of its own dishes does; a send always
    does, because its stock check reads what the other bills hold."""
    turn = func.pg_advisory_xact_lock(func.hashtext(f"free-items:{business_id}"))
    if not sale:
        await session.execute(select(turn))
        return
    gives = Promo.kind == "bonus_item"
    if items is not None:
        gives = and_(gives, Promo.is_active.is_(True), or_(Promo.item_id.is_(None), Promo.item_id.in_(items)))
    await session.execute(select(turn).where(exists().where(gives)))


# ── the shelf ───────────────────────────────────────────────────────────────


PROMISED = text("""
    select l->>'item_id', l->>'variant_id', l->>'quantity', count(*)
    from orders o, lateral (
        select l from jsonb_array_elements(case jsonb_typeof(o.cart->'lines') when 'array' then o.cart->'lines' else '[]' end) l
        where coalesce(l->>'sent_batch', '0') <> '0'
        union all
        select l from jsonb_array_elements(case jsonb_typeof(o.cart->'free') when 'array' then o.cart->'free' else '[]' end) l
    ) sent(l)
    where o.status = 'open' and o.cart is not null and o.id is distinct from cast(:but_not as uuid)
    group by 1, 2, 3
""")


class Shelf:
    """How much of every item is still free to give away."""

    def __init__(self, session: AsyncSession, left: dict[uuid.UUID, Decimal], recipes: dict[uuid.UUID, list],
                 sizes: dict[uuid.UUID, uuid.UUID], units: dict[uuid.UUID, uuid.UUID | None] | None = None, factors: dict | None = None):
        """`recipes`: by size, rows of (component, quantity, unit). `units`: what each item is counted in."""
        self.session, self.left, self.recipes, self.sizes, self.units, self.factors = session, left, recipes, sizes, units or {}, factors or {}

    @classmethod
    async def look(cls, session: AsyncSession, *, but_not: uuid.UUID | None = None) -> "Shelf":
        """The books, less what the open bills (`but_not` this one) were already sent."""
        left, sizes, units, recipes = {}, {}, {}, {}
        for item_id, stock, unit, size in (await session.execute(
            select(Item.id, Item.current_stock, Item.uom_id, ItemVariant.id)
            .outerjoin(ItemVariant, and_(ItemVariant.item_id == Item.id, ItemVariant.is_default.is_(True)))
        )).all():
            left[item_id], units[item_id] = Decimal(stock), unit
            if size is not None:
                sizes[item_id] = size
        for r in (await session.execute(
            select(RecipeLine.variant_id, RecipeLine.component_item_id, RecipeLine.quantity, RecipeLine.uom_id).where(RecipeLine.is_active.is_(True))
        )).all():
            recipes.setdefault(r.variant_id, []).append(r)
        mixed = any(r.uom_id not in (None, units[r.component_item_id]) for lines in recipes.values() for r in lines)
        shelf = cls(session, left, recipes, sizes, units, await conversions(session) if mixed else None)
        # Only what was sent or given, equal ones together: the carts themselves are a hundred times that.
        for item_id, size, quantity, times in (await session.execute(PROMISED, {"but_not": but_not})).all():
            await shelf.take(uuid.UUID(item_id), uuid.UUID(size) if size else None, Decimal(quantity), times=times)
        return shelf

    def copy(self) -> "Shelf":
        return Shelf(self.session, dict(self.left), self.recipes, self.sizes, self.units, self.factors)

    async def _needs(self, item_id: uuid.UUID, variant_id: uuid.UUID | None, quantity: Decimal) -> dict[uuid.UUID, Decimal] | None:
        """What making this takes off the books: the item itself, or what its recipe holds. None: the recipe cannot be read."""
        recipe = self.recipes.get(variant_id or self.sizes.get(item_id))
        if not recipe:
            return {item_id: Decimal(quantity)}
        needs = {}      # as catalog.recipe_needs does it
        for r in recipe:
            needed, unit = Decimal(r.quantity) * Decimal(quantity), self.units.get(r.component_item_id)
            if r.uom_id is not None and r.uom_id != unit:
                needed = convert(self.factors, needed, r.uom_id, unit) if unit is not None else None
                if needed is None:
                    return None
            needed = to_ledger_precision(needed)
            if needed > 0:
                needs[r.component_item_id] = needed
        return needs

    async def take(self, item_id: uuid.UUID, variant_id: uuid.UUID | None, quantity: Decimal, times: int = 1) -> None:
        """`times` separate portions: each is rounded to the gram by itself."""
        for i, n in (await self._needs(item_id, variant_id, quantity) or {}).items():
            self.left[i] = self.left.get(i, NONE) - n * times

    async def room(self, item_id: uuid.UUID, want: Decimal, *, portion: Decimal) -> Decimal:
        """How much of `want` there is, in whole portions."""
        needs = await self._needs(item_id, None, want)
        if needs is None:
            return NONE
        if self._holds(needs):
            return want
        # Multiplied before it is divided: a third of three is one, not 0,999.
        portions = min(max(self.left.get(i, NONE), NONE) * want / (n * portion) for i, n in needs.items() if n > 0)
        there = portions.to_integral_value(rounding=ROUND_FLOOR) * portion
        # What a recipe takes is rounded to the gram, and more so for one than for all of them.
        while there + portion < want and self._holds(await self._needs(item_id, None, there + portion) or {}):
            there += portion
        return there

    def _holds(self, needs: dict[uuid.UUID, Decimal]) -> bool:
        return all(self.left.get(i, NONE) >= n for i, n in needs.items() if n > 0)
