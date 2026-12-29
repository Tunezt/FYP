"""What one bill needs from the catalogue, asked for once.

A sale of four dishes used to ask the database a hundred questions: the default
size of this dish, its recipe, its options, the unit of its milk, then the same
for the next one. Every question goes there and back, and since a sale holds
its dishes until it is done, the other tills waited for all of them.

`async with at_hand(session, business_id, item_ids)` reads it in a few
questions before anything is held, and keeps it with the session until the
block ends. The functions that used to ask (`default_variant`, `recipe_needs`,
`pricing_config`, `load_rules` ...) look here first and ask only for what is
not here, so they work the same without it.

Stock is the exception: it is read when it is held (`stock.hold_stock`), never
from here.
"""
from __future__ import annotations

import functools
import uuid
from contextlib import asynccontextmanager
from decimal import Decimal

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.models import (
    Account, Business, Item, ItemVariant, LoyaltySettings, Modifier, ModifierGroup, PostingRule, PricingSettings, RecipeLine, Staff,
    UomConversion,
)
from app.models.models import in_entry_order

_KEY = "at_hand"
SALE_EVENTS = ("OrderCompleted", "PointsEarned")


class AtHand:
    def __init__(self):
        self.business: Business | None = None
        self.pricing: PricingSettings | None = None
        self.loyalty: LoyaltySettings | None = None
        self.staff: Staff | None = None
        self.shift: dict[uuid.UUID, uuid.UUID | None] = {}
        self.rules: list | None = None                                    # today's promos (promos.load_rules)
        self.asked: set[uuid.UUID] = set()                                # complete here; `items` also holds what their recipes use
        self.items: dict[uuid.UUID, Item] = {}
        self.variants: dict[uuid.UUID, list[ItemVariant]] = {}            # by item, also those switched off
        self.recipes: dict[uuid.UUID, list[RecipeLine]] = {}              # by variant, active lines
        self.groups: dict[uuid.UUID, list[ModifierGroup]] = {}            # by item, active
        self.modifiers: dict[uuid.UUID, Modifier] = {}
        self.factors: dict[tuple[uuid.UUID, uuid.UUID], Decimal] | None = None      # the conversions these recipes need
        self.posting: dict[str, dict[str, PostingRule]] = {}              # by event, then component
        self.accounts: dict[str, uuid.UUID] = {}

    def has(self, item_id: uuid.UUID) -> bool:
        return item_id in self.asked

    def default(self, item_id: uuid.UUID) -> ItemVariant | None:
        return next((v for v in self.variants[item_id] if v.is_default), None)

    def made_to_order(self, item_id: uuid.UUID) -> bool:
        return any(v.is_active and self.recipes.get(v.id) for v in self.variants[item_id])

    def from_the_shelf(self) -> list[uuid.UUID]:
        """The items whose own stock this bill can take: all but the dishes that are only made to order."""
        used = {l.component_item_id for i in self.asked for v in self.variants[i] for l in self.recipes.get(v.id, ())}
        return [i for i in self.items if i in used or not self.made_to_order(i)]

    async def settings(self, session: AsyncSession, business_id: uuid.UUID, staff_id: uuid.UUID | None) -> None:
        if self.business is not None:
            return
        row = (await session.execute(
            select(Business, PricingSettings, LoyaltySettings, Staff)
            .outerjoin(PricingSettings, PricingSettings.business_id == Business.id)
            .outerjoin(LoyaltySettings, LoyaltySettings.business_id == Business.id)
            .outerjoin(Staff, and_(Staff.business_id == Business.id, Staff.id == staff_id))
            .where(Business.id == business_id)
        )).first()
        if row is not None:
            self.business, self.pricing, self.loyalty, self.staff = row

    async def dishes(self, session: AsyncSession, item_ids: set[uuid.UUID]) -> None:
        """These items and what their recipes use, with sizes, recipes and options."""
        new = item_ids - self.asked
        if not new:
            return
        used = (
            select(RecipeLine.component_item_id).join(ItemVariant, ItemVariant.id == RecipeLine.variant_id)
            .where(ItemVariant.item_id.in_(new), RecipeLine.is_active.is_(True))
        )
        await self._read(session, or_(Item.id.in_(new), Item.id.in_(used)))
        self.asked |= new
        for item_id in new:         # also one the café does not have: it has no sizes, and the caller says so
            self.variants.setdefault(item_id, [])
        for group, modifier in (await session.execute(
            select(ModifierGroup, Modifier).outerjoin(Modifier, and_(Modifier.group_id == ModifierGroup.id, Modifier.is_active.is_(True)))
            .where(ModifierGroup.item_id.in_(new), ModifierGroup.is_active.is_(True))
        )).all():
            mine = self.groups.setdefault(group.item_id, [])
            if group not in mine:
                mine.append(group)
            if modifier is not None:
                self.modifiers[modifier.id] = modifier

    async def _read(self, session: AsyncSession, which) -> None:
        used, there, back = aliased(Item), aliased(UomConversion), aliased(UomConversion)
        if self.factors is None:
            self.factors = {}
        for item, variant, line, counted_in, factor, reverse in (await session.execute(
            select(Item, ItemVariant, RecipeLine, used.uom_id, there.factor, back.factor).outerjoin(ItemVariant, ItemVariant.item_id == Item.id)
            .outerjoin(RecipeLine, and_(RecipeLine.variant_id == ItemVariant.id, RecipeLine.is_active.is_(True)))
            .outerjoin(used, used.id == RecipeLine.component_item_id)
            .outerjoin(there, and_(there.from_uom_id == RecipeLine.uom_id, there.to_uom_id == used.uom_id))
            .outerjoin(back, and_(back.from_uom_id == used.uom_id, back.to_uom_id == RecipeLine.uom_id))
            .where(which).order_by(*in_entry_order(RecipeLine))
        )).all():
            self.items[item.id] = item
            sizes = self.variants.setdefault(item.id, [])
            if variant is not None and variant not in sizes:
                sizes.append(variant)
            if line is not None and line not in (recipe := self.recipes.setdefault(variant.id, [])):
                recipe.append(line)
            if factor is not None:
                self.factors[line.uom_id, counted_in] = Decimal(factor)
            if reverse is not None:
                self.factors[counted_in, line.uom_id] = Decimal(reverse)

    async def after_waiting(self, session: AsyncSession, sizes: set[uuid.UUID | None]) -> None:
        """The items were just held, and so read anew. If goods came in or a price changed while this
        sale waited for them, the sizes read before are old: a sale costs what the stock costs now.
        The item says so of its ordinary size only; another one on the bill (`sizes`) is read again."""
        if any(v.is_default and (v.sell_price, v.cost_price) != (i.sell_price, i.cost_price) or not v.is_default and v.id in sizes
               for i in self.items.values() for v in self.variants[i.id]):
            await session.execute(select(ItemVariant).where(ItemVariant.item_id.in_(self.items)), execution_options={"populate_existing": True})

    async def books(self, session: AsyncSession) -> None:
        """The posting rules of a sale with their accounts."""
        if self.posting:
            return
        debit, credit = aliased(Account), aliased(Account)
        self.posting = {event: {} for event in SALE_EVENTS}
        for rule, debit_id, credit_id in (await session.execute(
            select(PostingRule, debit.id, credit.id)
            .outerjoin(debit, and_(debit.code == PostingRule.debit_code, debit.is_active.is_(True)))
            .outerjoin(credit, and_(credit.code == PostingRule.credit_code, credit.is_active.is_(True)))
            .where(PostingRule.event_type.in_(SALE_EVENTS), PostingRule.is_active.is_(True))
        )).all():
            self.posting[rule.event_type][rule.component] = rule
            self.accounts |= {code: id_ for code, id_ in ((rule.debit_code, debit_id), (rule.credit_code, credit_id)) if id_ is not None}


async def conversions(session: AsyncSession) -> dict[tuple[uuid.UUID, uuid.UUID], Decimal]:
    """Every unit conversion of the café: a short list."""
    return {(a, b): Decimal(factor) for a, b, factor in (await session.execute(
        select(UomConversion.from_uom_id, UomConversion.to_uom_id, UomConversion.factor))).all()}


def convert(factors: dict[tuple[uuid.UUID, uuid.UUID], Decimal], quantity: Decimal, a: uuid.UUID, b: uuid.UUID) -> Decimal | None:
    """`quantity` of unit `a` in unit `b`, by the row for it or its reverse. None: there is neither."""
    if (a, b) in factors:
        return quantity * factors[a, b]
    if (b, a) in factors:
        return quantity / factors[b, a]
    return None


def held_in(session: AsyncSession) -> AtHand | None:
    return session.info.get(_KEY) if session is not None else None


@asynccontextmanager
async def at_hand(session: AsyncSession, business_id: uuid.UUID, item_ids=(), *, staff_id: uuid.UUID | None = None, cart: dict | None = None):
    """`cart`: the open bill, whose promos and free items count too. Inside another
    block it adds what is missing to that one."""
    from app.services.promos import load_rules

    hand = held_in(session)
    outermost = hand is None
    if outermost:
        hand = session.info[_KEY] = AtHand()
    try:
        await hand.settings(session, business_id, staff_id)
        if hand.rules is None:
            hand.rules = await load_rules(session)
        wanted = set(item_ids)
        for item_id, bonus_id in [(r.item_id, r.bonus_item_id) for r in hand.rules if r.item_id is None or r.item_id in wanted]:
            wanted |= {i for i in (item_id, bonus_id) if i is not None}
        for rule in ((cart or {}).get("promo_rules") or {}).values():
            wanted |= {uuid.UUID(rule[k]) for k in ("item_id", "bonus_item_id") if rule.get(k)}
        wanted |= {uuid.UUID(l["item_id"]) for l in (cart or {}).get("free", [])}
        await hand.dishes(session, wanted)
        yield hand
    finally:
        if outermost:
            session.info.pop(_KEY, None)


def with_the_catalogue(fn):
    """For what prices or sells `lines`: all of it runs inside `at_hand`."""
    @functools.wraps(fn)
    async def run(session: AsyncSession, *, business_id: uuid.UUID, lines: list, **about):
        ticket = about.get("ticket")
        async with at_hand(session, business_id, [l.item_id for l in lines], staff_id=about.get("staff_id"),
                           cart=ticket.cart if ticket is not None else about.get("cart")):
            return await fn(session, business_id=business_id, lines=lines, **about)
    return run
