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
from typing import NamedTuple

from sqlalchemy import and_, exists, func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Item, Promo
from app.services.at_hand import AtHand, convert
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


async def promise(session: AsyncSession, rules: list[PromoRule], shelf: Shelf | None = None) -> dict[str, uuid.UUID]:
    """For the menu: the free item, by rule, of every promo that cannot give it right now. One of "buy one get
    one" of the same dish needs both on the shelf."""
    giving = [r for r in rules if r.kind == "bonus_item" and r.item_id is not None]
    sold_out: dict[str, uuid.UUID] = {}
    if not giving:
        return sold_out
    shelf = shelf or await Shelf.look(session)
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


_SENT = """
    with sent as (
        select l->>'item_id' item_id, l->>'variant_id' variant_id, l->>'quantity' quantity, count(*) times
        from orders o, lateral (
            select l from jsonb_array_elements(case jsonb_typeof(o.cart->'lines') when 'array' then o.cart->'lines' else '[]' end) l
            where coalesce(l->>'sent_batch', '0') <> '0'
            union all
            select l from jsonb_array_elements(case jsonb_typeof(o.cart->'free') when 'array' then o.cart->'free' else '[]' end) l
        ) sent(l)
        where o.status = 'open' and o.cart is not null and o.id is distinct from cast(:but_not as uuid)
        group by 1, 2, 3
    )
"""

PROMISED = text(_SENT + """
    select sent.item_id, sent.variant_id, sent.quantity, sent.times, v.id size, r.id, r.component_item_id, r.quantity, r.uom_id, c.uom_id,
           f.factor there, b.factor back
    from sent
    left join item_variants v on v.item_id = cast(sent.item_id as uuid) and (v.id = cast(sent.variant_id as uuid) or (sent.variant_id is null and v.is_default))
    left join recipe_lines r on r.variant_id = v.id and r.is_active
    left join items c on c.id = r.component_item_id
    left join uom_conversions f on f.from_uom_id = r.uom_id and f.to_uom_id = c.uom_id
    left join uom_conversions b on b.from_uom_id = c.uom_id and b.to_uom_id = r.uom_id
""")

# The same for the whole menu, which reads every recipe anyway: `gone` is what was sent of the item.
CATALOGUE = text(_SENT + """
    select i.id, i.name, i.unit, i.current_stock, i.uom_id, g.gone, v.id size, v.name, v.is_default, v.is_active,
           r.id, r.component_item_id, r.quantity, r.uom_id, c.uom_id, f.factor there, b.factor back
    from items i
    left join (
        select cast(item_id as uuid) item_id, array_agg(concat_ws(' ', quantity, times, variant_id)) gone from sent group by 1
    ) g on g.item_id = i.id
    left join item_variants v on v.item_id = i.id
    left join recipe_lines r on r.variant_id = v.id and r.is_active
    left join items c on c.id = r.component_item_id
    left join uom_conversions f on f.from_uom_id = r.uom_id and f.to_uom_id = c.uom_id
    left join uom_conversions b on b.from_uom_id = c.uom_id and b.to_uom_id = r.uom_id
""")

MOST = Decimal(999)     # what the till lets one line go up to


class Part(NamedTuple):
    """One line of a recipe."""

    component_item_id: uuid.UUID
    quantity: Decimal
    uom_id: uuid.UUID | None


class _Reading:
    """The recipes in the rows of the two questions above: each row ends with one line of a recipe."""

    def __init__(self):
        self.recipes: dict[uuid.UUID, list[Part]] = {}
        self.units: dict[uuid.UUID, uuid.UUID | None] = {}
        self.factors: dict[tuple, Decimal] = {}
        self._seen: set[uuid.UUID] = set()

    def part(self, size, line, component, quantity, unit, counted_in, there, back) -> None:
        if line is None or line in self._seen:
            return
        self._seen.add(line)
        self.units[component] = counted_in
        self.recipes.setdefault(size, []).append(Part(component, Decimal(quantity), unit))
        if there is not None:
            self.factors[unit, counted_in] = Decimal(there)
        if back is not None:
            self.factors[counted_in, unit] = Decimal(back)


async def promised(session: AsyncSession, *, but_not: uuid.UUID | None = None) -> dict[uuid.UUID, Decimal]:
    """What the open bills (`but_not` this one) were already sent or given, in what it takes off the books: the
    item itself, or the ingredients of a dish. One question; the carts themselves are a hundred times what it answers."""
    read, sent, sizes = _Reading(), {}, {}
    for item_id, variant_id, quantity, times, size, *line in (await session.execute(PROMISED, {"but_not": but_not})).all():
        item_id, variant_id = uuid.UUID(item_id), uuid.UUID(variant_id) if variant_id else None
        sent[item_id, variant_id, quantity] = times
        if size is not None and variant_id is None:
            sizes[item_id] = size
        read.part(size, *line)
    shelf = Shelf(session, {}, read.recipes, sizes, read.units, read.factors)
    for (item_id, variant_id, quantity), times in sent.items():
        await shelf.take(item_id, variant_id, Decimal(quantity), times=times)
    return {i: -n for i, n in shelf.left.items()}


@dataclass(frozen=True)
class Short:
    """A dish or an item that cannot be made or given (any more), and what there is too little of."""

    item_id: uuid.UUID
    item: str                      # what the customer ordered, with its size when it has several
    lacks: str | None              # the ingredient; None: the item itself is counted
    left: Decimal                  # how much of that is left for this order
    unit: str
    some: bool                     # one more could still be made: it is the amount that is too much
    unreadable: bool = False       # an ingredient has no unit, so the recipe says nothing: the owner has to set it


class Shelf:
    """How much of every item is still free to give away, and so the one answer to "can this still be ordered?".
    The till's menu, its cart, the guest's menu, the send to the kitchen and the payment all ask here:

      * a dish with a recipe is there as long as its ingredients make one more, each size by itself;
      * a counted item is there as long as one is left;
      * what an open bill was already sent is spoken for, though it leaves the books only when it is paid."""

    def __init__(self, session: AsyncSession, left: dict[uuid.UUID, Decimal], recipes: dict[uuid.UUID, list],
                 sizes: dict[uuid.UUID, uuid.UUID], units: dict[uuid.UUID, uuid.UUID | None] | None = None, factors: dict | None = None,
                 names: dict[uuid.UUID, tuple[str, str]] | None = None, menu: dict[uuid.UUID, dict[uuid.UUID, str]] | None = None):
        """`recipes`: by size, rows of (component, quantity, unit). `units`: what each item is counted in.
        `names`: of every item, with its unit in words. `menu`: the sizes on the menu now, by item."""
        self.session, self.left, self.recipes, self.sizes, self.units, self.factors = session, left, recipes, sizes, units or {}, factors or {}
        self.names, self.menu = names or {}, menu or {}

    @classmethod
    async def look(cls, session: AsyncSession, *, but_not: uuid.UUID | None = None) -> "Shelf":
        """The whole menu: the books, less what the open bills (`but_not` this one) were already sent."""
        read, left, sizes, names, menu, units, sent = _Reading(), {}, {}, {}, {}, {}, {}
        for item_id, name, unit, stock, counted_in, gone, size, size_name, is_default, is_active, *line in (
            await session.execute(CATALOGUE, {"but_not": but_not})
        ).all():
            if item_id not in left:
                left[item_id], names[item_id], units[item_id] = Decimal(stock), (name, unit), counted_in
                if gone:
                    sent[item_id] = gone
            if is_default:
                sizes[item_id] = size
            if is_active:
                menu.setdefault(item_id, {})[size] = size_name
            read.part(size, *line)
        shelf = cls(session, left, read.recipes, sizes, units, read.factors, names, menu)
        for item_id, gone in sent.items():
            for line in gone:
                quantity, times, *variant = line.split(" ")
                await shelf.take(item_id, uuid.UUID(variant[0]) if variant else None, Decimal(quantity), times=int(times))
        return shelf

    @classmethod
    def of(cls, session: AsyncSession, hand: AtHand, left: dict[uuid.UUID, Decimal] | None = None) -> "Shelf":
        """Only what a cart needs, from what is read already (services/at_hand.py). `left`: what the
        books hold now, when the caller holds the items; else as they were just read."""
        return cls(
            session, dict(left) if left is not None else {i: Decimal(item.current_stock) for i, item in hand.items.items()}, hand.recipes,
            {i: v.id for i, sizes in hand.variants.items() for v in sizes if v.is_default},
            {i: item.uom_id for i, item in hand.items.items()}, hand.factors,
            {i: (item.name, item.unit) for i, item in hand.items.items()},
            {i: {v.id: v.name for v in sizes if v.is_active} for i, sizes in hand.variants.items()},
        )

    def keep(self, spoken_for: dict[uuid.UUID, Decimal]) -> None:
        for i, n in spoken_for.items():
            self.left[i] = self.left.get(i, NONE) - n

    def copy(self) -> "Shelf":
        return Shelf(self.session, dict(self.left), self.recipes, self.sizes, self.units, self.factors, self.names, self.menu)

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

    async def room(self, item_id: uuid.UUID, want: Decimal, *, portion: Decimal, size: uuid.UUID | None = None) -> Decimal:
        """How much of `want` there is, in whole portions."""
        needs = await self._needs(item_id, size, want)
        if needs is None:
            return NONE
        if self._holds(needs):
            return want
        # Multiplied before it is divided: a third of three is one, not 0,999.
        portions = min(max(self.left.get(i, NONE), NONE) * want / (n * portion) for i, n in needs.items() if n > 0)
        there = portions.to_integral_value(rounding=ROUND_FLOOR) * portion
        # What a recipe takes is rounded to the gram, and more so for one than for all of them.
        while there + portion < want and self._holds(await self._needs(item_id, size, there + portion) or {}):
            there += portion
        return there

    def _holds(self, needs: dict[uuid.UUID, Decimal]) -> bool:
        return all(self.left.get(i, NONE) >= n for i, n in needs.items() if n > 0)

    def made_to_order(self, item_id: uuid.UUID) -> bool:
        return any(self.recipes.get(size) for size in self.menu.get(item_id, ()))

    async def servings(self, item_id: uuid.UUID, size: uuid.UUID | None = None) -> int:
        """How many more can be made or given, up to what one line on the till can hold."""
        return int(await self.room(item_id, MOST, portion=Decimal(1), size=size))

    async def is_there(self, item_id: uuid.UUID, size: uuid.UUID | None = None) -> bool:
        """Can one more be ordered? A counted item is there down to its last bit: the till also sells by weight."""
        if self.recipes.get(size or self.sizes.get(item_id)):
            needs = await self._needs(item_id, size, Decimal(1))
            return needs is not None and self._holds(needs)
        return self.left.get(item_id, NONE) > 0

    async def on_the_menu(self, item_id: uuid.UUID) -> bool:
        """An item is out when every size of it is."""
        sizes = self.menu.get(item_id) or {None: ""}
        return any([await self.is_there(item_id, size) for size in sizes])

    async def order(self, item_id: uuid.UUID, size: uuid.UUID | None, quantity: Decimal) -> Short | None:
        """Take what this line of a cart needs; or, taking nothing, say what there is too little of. Two dishes
        of the same fish are gone through one after the other, so the second one finds what the first one left."""
        needs = await self._needs(item_id, size, quantity)
        if needs is not None and self._holds(needs):
            for i, n in needs.items():
                self.left[i] = self.left.get(i, NONE) - n
            return None
        lacking = next((i for i, n in (needs or {}).items() if n > 0 and self.left.get(i, NONE) < n), item_id)
        name, unit = self.names.get(lacking, ("", ""))
        sizes = self.menu.get(item_id, {})
        ordered = self.names.get(item_id, ("", ""))[0]
        if len(sizes) > 1 and size in sizes:
            ordered = f"{ordered} · {sizes[size]}"
        return Short(item_id=item_id, item=ordered, lacks=name if lacking != item_id else None, left=max(self.left.get(lacking, NONE), NONE), unit=unit,
                     some=needs is not None and await self.is_there(item_id, size), unreadable=needs is None)
