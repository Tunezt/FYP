"""Stock velocity / reorder-point math (PROJECT_BRIEF Section 7 — locked formulas).

average_daily_usage = trailing-window sales quantity / window days
days_remaining      = current_stock / average_daily_usage

Deterministic backend calculation — the LLM only narrates the results. Runs
nightly for every business AND synchronously after each sale write, so a sudden
depletion surfaces immediately instead of waiting for the next cron run.
"""
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import Numeric, and_, case, func, or_, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.models import Alert, Item, Sale, StockMovement

VELOCITY_WINDOW_DAYS = 14
TOLD_DAYS = 7       # how long a warning speaks for a condition that stays; then it is said once more


@dataclass
class VelocityReading:
    item_id: uuid.UUID
    item_name: str
    unit: str
    current_stock: Decimal
    average_daily_usage: Decimal
    days_remaining: Decimal | None  # None = no usage in window ("not moving")


async def compute_item_velocity(session: AsyncSession, item: Item, sold: Decimal | None = None) -> VelocityReading:
    """`sold`: what was sold in the window, when the caller knows it already."""
    since = datetime.now(timezone.utc) - timedelta(days=VELOCITY_WINDOW_DAYS)
    if sold is None:
        sold = (
            await session.execute(
                select(func.coalesce(func.sum(Sale.quantity), 0)).where(
                    Sale.item_id == item.id, Sale.sold_at >= since
                )
            )
        ).scalar_one()
    avg_daily = Decimal(sold) / VELOCITY_WINDOW_DAYS
    days_remaining = (
        (item.current_stock / avg_daily).quantize(Decimal("0.1")) if avg_daily > 0 else None
    )
    return VelocityReading(
        item_id=item.id,
        item_name=item.name,
        unit=item.unit,
        current_stock=item.current_stock,
        average_daily_usage=avg_daily.quantize(Decimal("0.001")),
        days_remaining=days_remaining,
    )


def _fmt_num(value, lang: str = "id", decimals: int = 1) -> str:
    d = Decimal(str(value))
    if d and abs(d) < 1:
        # Below 1, keep two significant digits so 0.03 kg never reads as "0".
        decimals = min(6, max(decimals, 1 - d.adjusted()))
    text = f"{d:.{decimals}f}".rstrip("0").rstrip(".")
    if text in ("", "-0"):
        text = "0"
    return text if lang == "en" else text.replace(".", ",")


STOCK_ALERTS = ("low_stock", "stockout_risk")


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
    session: AsyncSession, item: Item, moment: datetime, sold: Decimal | None = None
) -> tuple[VelocityReading, Decimal | None, str | None]:
    """How an item stands for a warning of the till: its pace, the days left
    (0 = out) and how urgent that is, None when there is nothing to say."""
    reading = await compute_item_velocity(session, item, sold)
    days = reading.days_remaining
    minimum = item.reorder_threshold or 0
    if days is None and item.current_stock <= 0 and (
        # An ingredient: recipes use it up, it is never sold itself.
        await _moved(session, item.id, StockMovement.reason == "sale", StockMovement.created_at >= moment - timedelta(days=VELOCITY_WINDOW_DAYS))
        # It has a minimum and was counted once: 0 is a figure, not a blank.
        or (minimum > 0 and await _moved(session, item.id))
    ):
        days = Decimal(0)
    if days is not None and days <= Decimal(str(get_settings().low_stock_days_threshold)):
        return reading, days, stock_severity(days)
    return reading, days, "medium" if 0 < item.current_stock <= minimum else None


async def warned_about(session: AsyncSession, item_ids: list[uuid.UUID]) -> list[uuid.UUID]:
    """Which of these items ever had a stock warning: a long import asks once, not once per item."""
    return list((await session.execute(
        select(Alert.related_item_id).where(Alert.related_item_id.in_(item_ids), Alert.type.in_(STOCK_ALERTS))
        .distinct().order_by(Alert.related_item_id))).scalars())


async def close_what_is_over(
    session: AsyncSession, item: Item, moment: datetime, *, restocked: bool = False, sold: Decimal | None = None
) -> None:
    """Close the warnings that are no longer true: all of them when the item is
    not low any more, and after new stock also those that say something worse
    than how it stands now. New stock ends what the owner had answered too, so
    that the next time it runs low is told."""
    since = moment - timedelta(days=TOLD_DAYS)
    live = [*_about(item.id), _not_over if restocked else _closed.is_(None),
            or_(Alert.is_acknowledged.is_(False), Alert.created_at >= since) if restocked else Alert.is_acknowledged.is_(False)]
    if (await session.execute(select(Alert.id).where(*live).limit(1))).first() is None:
        return
    from app.jobs.rules import _typical_delivery_days

    _, days, severity = await _state(session, item, moment, sold)
    if severity is None and days is not None and days < await _typical_delivery_days(session, item.id):
        severity = "medium"     # out before the next delivery: the night's own warning
    if severity is not None:
        if not restocked:
            return
        live.append(_rank() < urgency(severity, {"stock": item.current_stock}))
    await session.execute(
        update(Alert).where(*live).values(is_acknowledged=True, details=_marked("restocked" if restocked else "eased"))
    )


async def _moved(session: AsyncSession, item_id: uuid.UUID, *how) -> bool:
    return (
        await session.execute(select(StockMovement.id).where(StockMovement.item_id == item_id, *how).limit(1))
    ).first() is not None


@dataclass
class Pace:
    """How an item stood before the sale: sold in the window, on the books, and whether a warning is open."""
    sold: Decimal
    stock: Decimal
    warned: bool


async def pace_before(session: AsyncSession, item_ids: list[uuid.UUID]) -> dict[uuid.UUID, Pace]:
    """For `check_low_stock_after`: adding up two weeks of sales takes a moment, so a
    sale asks before it holds its items. Made-to-order items are left out by the caller."""
    if not item_ids:
        return {}
    since = datetime.now(timezone.utc) - timedelta(days=VELOCITY_WINDOW_DAYS)
    sold = select(func.coalesce(func.sum(Sale.quantity), 0)).where(Sale.item_id == Item.id, Sale.sold_at >= since).scalar_subquery()
    warned = select(Alert.id).where(Alert.related_item_id == Item.id, Alert.type.in_(STOCK_ALERTS), _closed.is_(None),
                                    Alert.is_acknowledged.is_(False)).exists()
    return {i: Pace(Decimal(n), Decimal(stock), w) for i, n, stock, w in (await session.execute(
        select(Item.id, sold, Item.current_stock, warned).where(Item.id.in_(item_ids)))).all()}


async def check_low_stock_after(
    session: AsyncSession, business_id: uuid.UUID, before: dict[uuid.UUID, Pace], held: dict[uuid.UUID, Decimal], took: dict[uuid.UUID, Decimal],
) -> None:
    """`check_low_stock_for_item` for what a sale just took (`took`, by item), asking
    nothing while there is nothing to say. `held` is the stock when the sale got
    hold of it: less than in `before` means that others sold some meanwhile."""
    moment = datetime.now(timezone.utc)
    for item_id, quantity in took.items():
        pace = before.get(item_id)
        if pace is None:
            continue
        sold = pace.sold + max(pace.stock - held[item_id], Decimal(0)) + quantity
        item = await session.get_one(Item, item_id)
        if pace.warned or (await _state(session, item, moment, sold))[2] is not None:
            await check_low_stock_for_item(session, business_id, item_id, sold=sold if pace.stock == held[item_id] else None)


async def check_low_stock_for_item(
    session: AsyncSession, business_id: uuid.UUID, item_id: uuid.UUID, now: datetime | None = None, sold: Decimal | None = None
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

    if sold is None and item_id in await made_to_order_item_ids(session):
        return None  # its ingredients are consumed, not its own stock (audit P0-4)
    moment = now or datetime.now(timezone.utc)
    reading, days, severity = await _state(session, item, moment, sold)
    if severity is None:
        await close_what_is_over(session, item, moment, sold=sold)
        return None

    # Same subject as the nightly stockout_risk rule (M10-T2), so an item
    # running low is one conversation, not two.
    from app.ai.periods import business_day
    from app.models import Business

    business = await session.get(Business, business_id)
    tz = business.timezone if business is not None else "Asia/Jakarta"
    start_hour = business.day_start_hour if business is not None else 0
    lang = "en" if business is not None and getattr(business, "language_preference", "id") == "en" else "id"
    en = lang == "en"
    rule_key = f"stock:{item_id}:{business_day(moment, tz, start_hour).isoformat()}"
    details = {"days_remaining": None if days is None else float(days), "stock": float(item.current_stock),
               "daily_usage": float(reading.average_daily_usage)}
    told = (
        await session.execute(
            select(Alert.id).where(
                *_about(item_id), _closed.is_(None), _rank() <= urgency(severity, details),
                or_(and_(Alert.is_acknowledged.is_(False), Alert.created_at >= moment - timedelta(days=TOLD_DAYS)), Alert.rule_key == rule_key),
            ).limit(1)
        )
    ).first()
    if told:
        return None

    stock_s = _fmt_num(item.current_stock, lang)
    act = REORDER[lang][severity]
    if item.current_stock <= 0:
        msg = f"{item.name}: out of stock. {act}" if en else f"{item.name}: habis. {act}"
    elif days is None or days > Decimal(str(get_settings().low_stock_days_threshold)):
        minimum_s = _fmt_num(item.reorder_threshold, lang)
        msg = (
            f"{item.name}: {stock_s} {item.unit} left, its minimum is {minimum_s} {item.unit}. {act}"
            if en else
            f"{item.name}: tinggal {stock_s} {item.unit}, minimumnya {minimum_s} {item.unit}. {act}"
        )
    else:
        days_s = _fmt_num(days, lang)
        usage_s = _fmt_num(reading.average_daily_usage, lang)
        day_word = "day" if days_s == "1" else "days"
        msg = (
            f"{item.name}: ~{days_s} {day_word} left ({stock_s} {item.unit} on hand, {usage_s}/day). {act}"
            if en else
            f"{item.name}: sisa ±{days_s} hari ({stock_s} {item.unit}, pakai {usage_s}/hari). {act}"
        )
    if await reopen_closed(session, item_id, rule_key, severity, msg, details, moment):
        return None
    await replace_open(session, item_id, urgency(severity, details), moment)
    alert = Alert(
        business_id=business_id,
        type="low_stock",
        rule_key=rule_key,
        related_item_id=item_id,
        metric="days_remaining",
        severity=severity,
        message=msg,
        details=details,
        created_at=moment,
    )
    session.add(alert)
    await session.flush()
    return alert
