"""Stock velocity / reorder-point math (PROJECT_BRIEF Section 7 — locked formulas).

average_daily_usage = what sales used up in the trailing window / window days
days_remaining      = current_stock / average_daily_usage

What sales used up is what was sold of the item itself plus what recipes took of
it: a fish is never sold, forty plates of Nasi Kuning are. This module is the one
place that adds it up; pages, WhatsApp, the till and the night all ask here.

Deterministic backend calculation — the LLM only narrates the results. Runs
nightly for every business AND synchronously after each sale write, so a sudden
depletion surfaces immediately instead of waiting for the next cron run.
"""
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal
from functools import lru_cache

from sqlalchemy import BindParameter, Numeric, Text, and_, any_, bindparam, case, cast, func, literal, or_, select, text, tuple_, union_all, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.models import Alert, Item, Order, OrderLine, RecipeLine, StockMovement

VELOCITY_WINDOW_DAYS = 14
CLOSED_DAYS = 3     # a cafe may be shut this long and still count as open all along
TOLD_DAYS = 7       # how long a warning speaks for a condition that stays; then it is said once more


@dataclass
class VelocityReading:
    item_id: uuid.UUID
    item_name: str
    unit: str
    current_stock: Decimal
    average_daily_usage: Decimal
    days_remaining: Decimal | None  # None = no usage in window ("not moving")


@dataclass(frozen=True)
class Usage:
    """What sales used up of one item in the window, and the days that is spread over."""
    used: Decimal
    days: Decimal


def _array(stmt):
    """`any(array(...))`: the database looks these few up by index. As a join it reads
    the lines of every year to find those of two weeks."""
    return any_(func.array(stmt.scalar_subquery()))


def used_since(since: datetime | BindParameter, item_ids: list[uuid.UUID] | BindParameter | None = None):
    """(item_id, used): what sales used up of each item, sold itself or taken by a
    recipe. A cancelled or refunded sale does not count, whether the goods came back
    or not. Counts, waste and corrections are not usage. A Sambal with a recipe that other
    recipes take from the shelf: only what was taken there. Sold itself it is made anew."""
    from app.services.catalog import kept_with_a_recipe

    kept = kept_with_a_recipe()

    def these(column):
        return () if item_ids is None else (column.in_(item_ids),)

    orders = select(Order.id).where(Order.sold_at >= since)
    ingredients = select(RecipeLine.component_item_id).where(*these(RecipeLine.component_item_id))
    # Every line: a cancelled one stands there twice, once with a minus. For a few items by item, for all of them by order.
    sold = select(OrderLine.item_id, OrderLine.quantity.label("used")).where(OrderLine.item_id.not_in(kept))
    if item_ids is None:
        sold = sold.where(OrderLine.order_id == _array(orders))
    else:
        sold = sold.join(Order, Order.id == OrderLine.order_id).where(Order.sold_at >= since, *these(OrderLine.item_id))
    # The books say what a recipe took. An item's own line is in `sold` already.
    taken = select(StockMovement.item_id, -StockMovement.qty_delta).where(
        StockMovement.item_id == _array(ingredients), StockMovement.created_at >= since,
        StockMovement.reason == "sale", StockMovement.source_type == "sale",
        StockMovement.source_id.not_in(select(OrderLine.id).where(OrderLine.order_id == _array(orders.where(Order.status.in_(("voided", "refunded")))))),
        or_(StockMovement.item_id.in_(kept),
            tuple_(StockMovement.source_id, StockMovement.item_id).not_in(select(OrderLine.id, OrderLine.item_id).where(OrderLine.item_id == _array(ingredients)))),
    )
    both = union_all(sold, taken).subquery()
    return select(both.c.item_id, func.sum(both.c.used).label("used")).group_by(both.c.item_id).subquery()


def cafe_sales(since: datetime | BindParameter, opened: datetime | BindParameter) -> tuple:
    """For `window_days`: the first sale of the whole cafe in the window, and the last one
    in the CLOSED_DAYS before it (`opened` is where those begin)."""
    sale = select(Order.sold_at).where(Order.status == "completed").limit(1)
    return (sale.where(Order.sold_at >= since).order_by(Order.sold_at).scalar_subquery(),
            sale.where(Order.sold_at >= opened, Order.sold_at < since).order_by(Order.sold_at.desc()).scalar_subquery())


def window_days(first: datetime | None, before: datetime | None, moment: datetime) -> Decimal:
    """Over how many days usage is spread: 14, and for a cafe that has just opened the
    days since its first sale, at least one. The days of the cafe, not of the item:
    one plate of a rare dish is not its daily pace. Sales of long ago, before a pause,
    do not make a cafe older. A sale just before the window does, when the cafe was shut
    for no more than CLOSED_DAYS after it: a day off does not make a running cafe
    younger, and a plate sold to try the till does not open one."""
    if first is None:
        return Decimal(1)
    if before is not None and first - before < timedelta(days=CLOSED_DAYS + 1):     # so many whole days without a sale at most
        return Decimal(VELOCITY_WINDOW_DAYS)
    return min(max(Decimal((moment - first).total_seconds()) / 86400, Decimal(1)), Decimal(VELOCITY_WINDOW_DAYS))


async def usage_by_item(session: AsyncSession, moment: datetime, item_ids: list[uuid.UUID] | None = None) -> tuple[dict[uuid.UUID, Decimal], Decimal]:
    """({item: used in the window}, over how many days), in one question."""
    since = moment - timedelta(days=VELOCITY_WINDOW_DAYS)
    used = used_since(since, item_ids)
    rows = (await session.execute(select(used.c.item_id, used.c.used, *cafe_sales(since, since - timedelta(days=CLOSED_DAYS))))).all()
    return {i: Decimal(n) for i, n, _, _ in rows}, window_days(*(rows[0][2:] if rows else (None, None)), moment)


def reading_of(item: Item, usage: Usage) -> VelocityReading:
    avg_daily = usage.used / usage.days
    return VelocityReading(
        item_id=item.id,
        item_name=item.name,
        unit=item.unit,
        current_stock=item.current_stock,
        average_daily_usage=avg_daily.quantize(Decimal("0.001")),
        days_remaining=(item.current_stock / avg_daily).quantize(Decimal("0.1")) if avg_daily > 0 else None,
    )


async def compute_item_velocity(session: AsyncSession, item: Item, usage: Usage | None = None) -> VelocityReading:
    """`usage`: when the caller knows it already."""
    if usage is None:
        used, days = await usage_by_item(session, datetime.now(timezone.utc), [item.id])
        usage = Usage(used.get(item.id, Decimal(0)), days)
    return reading_of(item, usage)


_ID_MARKS = str.maketrans(",.", ".,")


def _fmt_num(value, lang: str = "id", decimals: int = 1) -> str:
    d = Decimal(str(value))
    if d and abs(d) < 1:
        # Below 1, keep two significant digits so 0.03 kg never reads as "0".
        decimals = min(6, max(decimals, 1 - d.adjusted()))
    text = f"{d.quantize(Decimal(1).scaleb(-decimals), rounding=ROUND_HALF_UP):,f}"
    text = text.rstrip("0").rstrip(".") if "." in text else text
    if text in ("", "-0"):
        text = "0"
    return text if lang == "en" else text.translate(_ID_MARKS)


def stock_text(quantity, lang: str = "id") -> str:
    """How much is left, with the same digits on every page and in every message:
    two decimals, three under 0.1 (`formatQty` of the website does the same)."""
    return _fmt_num(quantity, lang, 2)


def days_text(days, lang: str = "id") -> str:
    """"±0,5 hari". What is left for less than an hour or so is not "±0 hari"
    (`formatDaysLeft` of the website does the same)."""
    n = _fmt_num(days, lang)
    n = ("<0.1" if lang == "en" else "<0,1") if n == "0" else f"{'~' if lang == 'en' else '±'}{n}"
    return f"{n} {'day' if n == '~1' else 'days'}" if lang == "en" else f"{n} hari"


def stock_words(
    name: str, unit: str, stock, days, daily_usage, severity: str, lang: str = "id", *, minimum=None, delivery: int | None = None
) -> str:
    """A stock warning in words, the same whoever writes it. `minimum`: that is what it is
    under. `delivery`: out before the next one, which comes every so many days; None when
    there were not two of them yet, for then nobody knows how long they take."""
    en = lang == "en"
    act = REORDER[lang][severity]
    left = f"{stock_text(stock, lang)} {unit}"
    if stock <= 0:
        return f"{name}: out of stock. {act}" if en else f"{name}: habis. {act}"
    if minimum is not None:
        least = f"{stock_text(minimum, lang)} {unit}"
        return f"{name}: {left} left, its minimum is {least}. {act}" if en else f"{name}: tinggal {left}, minimumnya {least}. {act}"
    left_for, pace = days_text(days, lang), _fmt_num(daily_usage, lang)
    if delivery is None:
        return f"{name}: {left_for} left ({left} on hand, {pace}/day). {act}" if en else f"{name}: sisa {left_for} ({left}, pakai {pace}/hari). {act}"
    if en:
        return f"{name}: runs out in {left_for} ({left}, uses {pace}/day); deliveries usually take {delivery} days. {act}"
    return f"{name}: sisa {left_for} ({left}, pakai {pace}/hari); kiriman biasa {delivery} hari. {act}"


STOCK_ALERTS = ("low_stock", "stockout_risk")


def shown_type(alert: Alert) -> str:
    """The kind of warning as the owner reads its name. "Stok habis sebelum kiriman" is
    said only of an item that had deliveries; before that it is simply low."""
    if alert.type == "stockout_risk" and (alert.details or {}).get("delivery_days", 0) is None:
        return "low_stock"
    return alert.type


def stock_severity(days_remaining) -> str:
    """How urgent a stock warning is, the same on every screen and message: out,
    or a day and less left = high (red); anything else worth a warning (three
    days and less, or out before the next delivery) = medium (light red)."""
    return "high" if days_remaining <= 1 else "medium"


# What to do about it, in the same words wherever a stock warning is written:
# the red one is the one that cannot wait.
REORDER = {
    "id": {"high": "Pesan ulang sekarang.", "medium": "Siapkan pesanan ulang."},
    "en": {"high": "Reorder now.", "medium": "Plan a reorder."},
}


def urgency(severity: str, details: dict | None = None) -> int:
    """How loud a warning is, the loudest lowest. An item that is out says more
    than "0.4 days left", though both are red."""
    if severity == "high" and details and "stock" in details and details["stock"] <= 0:
        return -1
    return {"high": 0, "medium": 1, "low": 2}.get(severity, 9)


# A warning the system closed by itself says why in its details: "restocked"
# (stock came in), "eased" (it sells slower now, or the minimum was lowered) or
# "replaced" (a warning at least as urgent took its place, answered or not).
# One the owner answered carries no such mark.
CLOSED = "closed"
_closed = Alert.details[CLOSED].astext
# New stock or a worse warning has not ended it yet: one that eased may still come back.
_not_over = func.coalesce(_closed, "eased") == "eased"


def _about(item_id: uuid.UUID) -> tuple:
    return Alert.related_item_id == item_id, Alert.type.in_(STOCK_ALERTS)


def _rank():
    """`urgency` of a stock warning, for the database."""
    return case(
        (and_(Alert.severity == "high", Alert.details["stock"].astext.cast(Numeric) <= 0), -1),
        (Alert.severity == "high", 0), (Alert.severity == "medium", 1), else_=2,
    )


def _marked(why: str):
    """The details of a warning with the reason it closed."""
    return func.coalesce(func.nullif(Alert.details, text("'null'::jsonb")), text("'{}'::jsonb")).op("||")(func.jsonb_build_object(CLOSED, why))


async def replace_open(session: AsyncSession, item_id: uuid.UUID, rank: int, moment: datetime) -> None:
    """A new stock warning takes the place of the ones still open about the same
    item, so the owner never reads "2 days left" next to "out". From then on it
    alone speaks for the item: when that one is over and the item is back at a
    milder level, that is a new state and not the one told before."""
    await session.execute(
        update(Alert).where(*_about(item_id), _not_over, _rank() >= rank, Alert.created_at >= moment - timedelta(days=TOLD_DAYS))
        .values(is_acknowledged=True, details=_marked("replaced"))
    )
    await session.execute(
        update(Alert).where(*_about(item_id), Alert.is_acknowledged.is_(False)).values(is_acknowledged=True)
    )


async def reopen_closed(
    session: AsyncSession, item_id: uuid.UUID, rule_key: str, severity: str, message: str, details: dict, moment: datetime
) -> bool:
    """An item that swings around the limit is one warning, not one per swing.
    The one the system closed is opened again, with today's figures and without
    a new message: the same day after new stock or a worse warning, within
    TOLD_DAYS when no stock came in at all. Low again on another day is news."""
    found = (
        await session.execute(
            select(Alert.id).where(
                *_about(item_id), _rank() == urgency(severity, details),
                or_(and_(_closed.in_(("restocked", "replaced")), Alert.rule_key == rule_key),
                    and_(_closed == "eased", Alert.created_at >= moment - timedelta(days=TOLD_DAYS))),
            ).order_by(Alert.created_at.desc()).limit(1)
        )
    ).first()
    if found is None:
        return False
    await replace_open(session, item_id, urgency(severity, details), moment)
    await session.execute(
        update(Alert).where(Alert.id == found.id).values(is_acknowledged=False, message=message, severity=severity, details=details)
    )
    return True


async def _state(
    session: AsyncSession, item: Item, moment: datetime, usage: Usage | None = None
) -> tuple[VelocityReading, Decimal | None, str | None]:
    """How an item stands for a warning of the till: its pace, the days left
    (0 = out) and how urgent that is, None when there is nothing to say."""
    reading = await compute_item_velocity(session, item, usage)
    days = reading.days_remaining
    minimum = item.reorder_threshold or 0
    if days is None and item.current_stock <= 0 and (
        # Every sale that took it was cancelled, and still it is gone.
        await _moved(session, item.id, StockMovement.reason == "sale", StockMovement.created_at >= moment - timedelta(days=VELOCITY_WINDOW_DAYS))
        # It has a minimum and was counted once: 0 is a figure, not a blank.
        or (minimum > 0 and await _moved(session, item.id))
    ):
        days = Decimal(0)
    if days is not None and days <= Decimal(str(get_settings().low_stock_days_threshold)):
        return reading, days, stock_severity(days)
    return reading, days, "medium" if 0 < item.current_stock <= minimum else None


async def close_what_is_over(
    session: AsyncSession, items: list[Item], moment: datetime, *, restocked: bool = False, usage: dict[uuid.UUID, Usage] | None = None
) -> None:
    """Close the warnings of these items that are no longer true: all of them when the
    item is not low any more, and after new stock also those that say something worse
    than how it stands now. New stock ends what the owner had answered too, so that
    the next time it runs low is told. The same few questions for one item and for forty."""
    since = moment - timedelta(days=TOLD_DAYS)
    live = [Alert.type.in_(STOCK_ALERTS), _not_over if restocked else _closed.is_(None),
            or_(Alert.is_acknowledged.is_(False), Alert.created_at >= since) if restocked else Alert.is_acknowledged.is_(False)]
    warned = set((await session.execute(
        select(Alert.related_item_id).where(Alert.related_item_id.in_([i.id for i in items]), *live).distinct())).scalars()) if items else ()
    if not warned:
        return
    if usage is None:
        used, days = await usage_by_item(session, datetime.now(timezone.utc), list(warned))
        usage = {i: Usage(used.get(i, Decimal(0)), days) for i in warned}
    from app.jobs.rules import typical_delivery_days

    horizons = await typical_delivery_days(session, list(warned))
    over: dict[int | None, list[uuid.UUID]] = {}       # by how urgent the item still is, None = not low
    for item in items:
        if item.id not in warned:
            continue
        _, left, severity = await _state(session, item, moment, usage[item.id])
        if severity is None and left is not None and left < horizons[item.id]:
            severity = "medium"     # out before the next delivery: the night's own warning
        over.setdefault(None if severity is None else urgency(severity, {"stock": item.current_stock}), []).append(item.id)
    for still, ids in over.items():
        if still is not None and not restocked:
            continue
        await session.execute(
            update(Alert).where(Alert.related_item_id.in_(ids), *live, *([] if still is None else [_rank() < still]))
            .values(is_acknowledged=True, details=_marked("restocked" if restocked else "eased"))
        )


async def _moved(session: AsyncSession, item_id: uuid.UUID, *how) -> bool:
    return (
        await session.execute(select(StockMovement.id).where(StockMovement.item_id == item_id, *how).limit(1))
    ).first() is not None


@dataclass
class Pace:
    """How an item stood before the sale."""
    used: Decimal               # by sales in the window
    days: Decimal               # the window
    stock: Decimal              # on the books
    warned: bool = False        # a warning is open
    told: int | None = None     # the most urgent one that still speaks for it, None = none does
    news: bool = True           # nothing was said about it lately: a warning is a new one, without asking
    delivery: int | None = None # days until goods usually come, looked up when that can matter


def _said():
    """(item_id, warned, told, lately): what was said about :ids, for `Pace`."""
    open_ = Alert.is_acknowledged.is_(False)
    speaks = and_(_closed.is_(None), or_(
        and_(open_, Alert.created_at >= bindparam("told", type_=Alert.created_at.type)),
        Alert.rule_key == literal("stock:") + cast(Alert.related_item_id, Text) + bindparam("today", type_=Text)))
    return (
        select(Alert.related_item_id.label("item_id"), func.bool_or(and_(open_, _closed.is_(None))).label("warned"), func.min(_rank()).filter(speaks).label("told"),
               func.bool_or(or_(open_, Alert.created_at >= bindparam("lately", type_=Alert.created_at.type))).label("lately"))
        .where(Alert.related_item_id.in_(bindparam("ids", expanding=True)), Alert.type.in_(STOCK_ALERTS)).group_by(Alert.related_item_id)
    )


@lru_cache
def _questions() -> tuple:
    """How items stand before a sale, and what was said about them: every sale asks
    this, so it is put into words once and only the figures change."""
    used = used_since(bindparam("since", type_=Order.sold_at.type), bindparam("ids", expanding=True))
    said = _said().subquery()
    return (
        select(Item.id, Item.current_stock, used.c.used, *cafe_sales(*(bindparam(k, type_=Order.sold_at.type) for k in ("since", "opened"))), said.c.warned, said.c.told, said.c.lately)
        .outerjoin(used, used.c.item_id == Item.id).outerjoin(said, said.c.item_id == Item.id).where(Item.id.in_(bindparam("ids", expanding=True))),
        _said(),
    )


async def _figures(session: AsyncSession, business_id: uuid.UUID, moment: datetime, item_ids: list[uuid.UUID]) -> dict:
    return {"ids": item_ids, "told": moment - timedelta(days=TOLD_DAYS), "lately": moment - timedelta(days=TOLD_DAYS + 1),
            "today": f":{await _today(session, business_id, moment)}"}


async def pace_before(session: AsyncSession, business_id: uuid.UUID, item_ids: list[uuid.UUID]) -> dict[uuid.UUID, Pace]:
    """For `check_low_stock_after`: adding up two weeks takes a moment, so a sale asks
    before it holds its items, once for all of them: what it sells and what its
    recipes use. Made-to-order items are left out by the caller."""
    if not item_ids:
        return {}
    moment = datetime.now(timezone.utc)
    since = moment - timedelta(days=VELOCITY_WINDOW_DAYS)
    rows = (await session.execute(_questions()[0], {
        "since": since, "opened": since - timedelta(days=CLOSED_DAYS), **await _figures(session, business_id, moment, item_ids)})).all()
    pace = {i: Pace(Decimal(n or 0), window_days(first, earlier, moment), Decimal(stock), bool(warned), told, not lately)
            for i, stock, n, first, earlier, warned, told, lately in rows}
    await _deliveries(session, pace, [i for i, p in pace.items() if p.warned])
    return pace


async def _deliveries(session: AsyncSession, pace: dict[uuid.UUID, Pace], item_ids: list[uuid.UUID]) -> None:
    """The night warns earlier than the till, by the days until a delivery: whether that is still true."""
    if item_ids:
        from app.jobs.rules import typical_delivery_days

        for item_id, days in (await typical_delivery_days(session, item_ids)).items():
            pace[item_id].delivery = days


async def check_low_stock_after(
    session: AsyncSession, business_id: uuid.UUID, before: dict[uuid.UUID, Pace], held: dict[uuid.UUID, Decimal], took: dict[uuid.UUID, Decimal],
) -> None:
    """`check_low_stock_for_item` for what a sale just used up (`took`, by item: sold
    itself or taken by a recipe). It holds these items, so others wait for it: it asks
    nothing while there is nothing new to say, and else once for all of them, for what
    `before` says may be old by now. `held` is the stock when the sale got hold of an
    item: less than in `before` means that others sold some meanwhile, more that goods came in."""
    moment = datetime.now(timezone.utc)
    pace = {i: before[i] for i in sorted(took) if i in before}
    items = {i: await session.get_one(Item, i) for i in pace}
    # What others sold meanwhile is usage too.
    usage = {i: Usage(p.used + max(p.stock - held[i], Decimal(0)) + took[i], p.days) for i, p in pace.items()}
    stand = {i: await _state(session, items[i], moment, usage[i]) for i in pace}

    def settled(item_id: uuid.UUID) -> bool:
        """Nothing to say that was not said, nothing to close."""
        p, (_, days, severity) = pace[item_id], stand[item_id]
        if severity is None:
            return not p.warned or days is not None and p.delivery is not None and days < p.delivery
        return p.told is not None and p.told <= urgency(severity, {"stock": items[item_id].current_stock})

    # Another sale does not take back what was said; goods that came in may have.
    ask = [i for i, p in pace.items() if not settled(i) or stand[i][2] is not None and p.stock < held[i]]
    if not ask:
        return
    if back := [i for i in ask if pace[i].stock < held[i]]:     # goods came in: what was sold meanwhile does not show in the stock
        used, days = await usage_by_item(session, moment, back)
        for i in back:
            usage[i] = Usage(used.get(i, Decimal(0)), days)
            stand[i] = await _state(session, items[i], moment, usage[i])
    said = {i: (bool(warned), told, not lately) for i, warned, told, lately in
            (await session.execute(_questions()[1], await _figures(session, business_id, moment, ask))).all()}
    for i in ask:
        pace[i].warned, pace[i].told, pace[i].news = said.get(i, (False, None, True))
    await _deliveries(session, pace, [i for i in ask if pace[i].warned and stand[i][2] is None and pace[i].delivery is None])
    for i in ask:
        reading, days, severity = stand[i]
        if settled(i):
            continue
        if severity is not None and pace[i].news:
            session.add(await _warning(session, business_id, items[i], moment, reading, days, severity))
        else:       # it takes the place of another one, or one is over
            await check_low_stock_for_item(session, business_id, i, usage=usage[i])


async def sweep_stock(session: AsyncSession, business_id: uuid.UUID, now: datetime | None = None) -> None:
    """`check_low_stock_for_item` for the whole cafe, once a night. A till writes about
    an item while it holds that item, and always takes several in the same order; so
    does the night, or the two would wait for each other for ever. All the reading
    comes first: only what is low or has a warning open is held, and not for long."""
    from app.jobs.rules import DEFAULT_DELIVERY_DAYS, delivery_habit
    from app.services.catalog import made_to_order_item_ids

    moment = now or datetime.now(timezone.utc)
    used, days = await usage_by_item(session, moment)
    made = await made_to_order_item_ids(session)      # their ingredients are looked at instead
    usage = {i: Usage(used.get(i, Decimal(0)), days) for i in (await session.execute(select(Item.id))).scalars() if i not in made}
    warned = set((await session.execute(
        select(Alert.related_item_id).where(Alert.type.in_(STOCK_ALERTS), Alert.is_acknowledged.is_(False)).distinct())).scalars())
    habit = await delivery_habit(session, [i for i, u in usage.items() if u.used > 0])
    few = get_settings().low_stock_days_threshold

    def matters(item: Item) -> bool:
        left = reading_of(item, usage[item.id]).days_remaining
        return (item.id in warned or item.current_stock <= max(item.reorder_threshold or 0, 0)
                or left is not None and left <= max(few, habit.get(item.id) or DEFAULT_DELIVERY_DAYS))

    items = (await session.execute(select(Item).where(Item.id.in_(usage)).execution_options(populate_existing=True))).scalars()
    held = (await session.execute(
        select(Item).where(Item.id.in_([i.id for i in items if matters(i)])).order_by(Item.id)
        .with_for_update(key_share=True).execution_options(populate_existing=True))).scalars().all()
    for item in held:
        await check_low_stock_for_item(session, business_id, item.id, now, usage=usage[item.id])
    await _figures_of_today(session, business_id, {i.id: i for i in held}, usage, habit, moment)


async def _figures_of_today(
    session: AsyncSession, business_id: uuid.UUID, held: dict[uuid.UUID, Item], usage: dict[uuid.UUID, Usage],
    habit: dict[uuid.UUID, int | None], moment: datetime,
) -> None:
    """A warning can stay open for days. The night writes into it how the item stands now,
    so that it says the same as the stock page: the same warning, as red as it was, not
    sent again. One the owner answered stays as it was. The version before wrote "low" for
    two to three days left; nothing does any more, and such a one becomes light red."""
    from app.jobs.rules import DEFAULT_DELIVERY_DAYS

    lang = await _lang(session, business_id)
    for id_, item_id, type_, severity, message, details in (await session.execute(
        select(Alert.id, Alert.related_item_id, Alert.type, Alert.severity, Alert.message, Alert.details)
        .where(Alert.related_item_id.in_(held), Alert.type.in_(STOCK_ALERTS), Alert.is_acknowledged.is_(False)).order_by(Alert.id))).all():
        item, level = held[item_id], "high" if severity == "high" else "medium"
        reading, days, by_till = await _state(session, item, moment, usage[item_id])
        delivery = habit.get(item_id)
        before = days is not None and days < (delivery or DEFAULT_DELIVERY_DAYS)
        if before and (type_ == "stockout_risk" or by_till is None):        # the night's own words
            words = stock_words(item.name, item.unit, item.current_stock, days, reading.average_daily_usage, level, lang, delivery=delivery)
            figures = {"delivery_days": delivery}
        elif by_till is not None:
            words, figures = (await _warning(session, business_id, item, moment, reading, days, level)).message, {}
        else:
            continue
        figures |= {"days_remaining": None if days is None else float(days), "stock": float(item.current_stock), "daily_usage": float(reading.average_daily_usage)}
        if (words, level, {**(details or {}), **figures}) != (message, severity, details):
            await session.execute(update(Alert).where(Alert.id == id_, Alert.is_acknowledged.is_(False))
                                  .values(message=words, severity=level, details={**(details or {}), **figures}))


async def _today(session: AsyncSession, business_id: uuid.UUID, moment: datetime) -> str:
    from app.ai.periods import business_day
    from app.models import Business

    business = await session.get(Business, business_id)
    tz = business.timezone if business is not None else "Asia/Jakarta"
    start_hour = business.day_start_hour if business is not None else 0
    return business_day(moment, tz, start_hour).isoformat()


async def _lang(session: AsyncSession, business_id: uuid.UUID) -> str:
    from app.models import Business

    business = await session.get(Business, business_id)
    return "en" if business is not None and getattr(business, "language_preference", "id") == "en" else "id"


async def _warning(
    session: AsyncSession, business_id: uuid.UUID, item: Item, moment: datetime, reading: VelocityReading, days: Decimal | None, severity: str
) -> Alert:
    """The warning in words, not saved yet."""
    by_days = days is not None and days <= Decimal(str(get_settings().low_stock_days_threshold))
    msg = stock_words(item.name, item.unit, item.current_stock, days, reading.average_daily_usage, severity, await _lang(session, business_id),
                      minimum=None if by_days else item.reorder_threshold)
    return Alert(
        id=uuid.uuid4(),        # with its own id it goes to the database together with others
        business_id=business_id,
        type="low_stock",
        # Same subject as the nightly stockout_risk rule (M10-T2), so an item
        # running low is one conversation, not two.
        rule_key=f"stock:{item.id}:{await _today(session, business_id, moment)}",
        related_item_id=item.id,
        metric="days_remaining",
        severity=severity,
        message=msg,
        details={"days_remaining": None if days is None else float(days), "stock": float(item.current_stock),
                 "daily_usage": float(reading.average_daily_usage)},
        created_at=moment,
    )


async def check_low_stock_for_item(
    session: AsyncSession, business_id: uuid.UUID, item_id: uuid.UUID, now: datetime | None = None, usage: Usage | None = None
) -> Alert | None:
    """Post-sale synchronous check. Inserts a low_stock alert when the item
    drops below the configured days-remaining threshold or its own minimum, or
    is out — unless a warning at least as urgent is still unanswered or was
    already given today (no nightly re-spam, no alert-per-sale storms). A milder
    one never holds a more urgent one back, nor does one from before the item
    came back in stock. Closes the warnings of an item that is no longer low."""
    item = await session.get(Item, item_id)
    if item is None:
        return None
    from app.services.catalog import made_to_order_item_ids

    if usage is None and item_id in await made_to_order_item_ids(session):
        return None  # its ingredients are consumed, not its own stock (audit P0-4)
    moment = now or datetime.now(timezone.utc)
    reading, days, severity = await _state(session, item, moment, usage)
    if severity is None:
        await close_what_is_over(session, [item], moment, usage=None if usage is None else {item_id: usage})
        return None

    alert = await _warning(session, business_id, item, moment, reading, days, severity)
    told = (
        await session.execute(
            select(Alert.id).where(
                *_about(item_id), _closed.is_(None), _rank() <= urgency(severity, alert.details),
                or_(and_(Alert.is_acknowledged.is_(False), Alert.created_at >= moment - timedelta(days=TOLD_DAYS)), Alert.rule_key == alert.rule_key),
            ).limit(1)
        )
    ).first()
    if told or await reopen_closed(session, item_id, alert.rule_key, severity, alert.message, alert.details, moment):
        return None
    await replace_open(session, item_id, urgency(severity, alert.details), moment)
    session.add(alert)
    await session.flush()
    return alert
