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

from sqlalchemy import Numeric, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.models import Alert, Item, Sale, StockMovement

VELOCITY_WINDOW_DAYS = 14


@dataclass
class VelocityReading:
    item_id: uuid.UUID
    item_name: str
    unit: str
    current_stock: Decimal
    average_daily_usage: Decimal
    days_remaining: Decimal | None  # None = no usage in window ("not moving")


async def compute_item_velocity(session: AsyncSession, item: Item) -> VelocityReading:
    since = datetime.now(timezone.utc) - timedelta(days=VELOCITY_WINDOW_DAYS)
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


def urgency(severity: str, details: dict | None = None) -> int:
    """How loud a warning is, the loudest lowest. An item that is out says more
    than "0.4 days left", though both are red."""
    if severity == "high" and details and "stock" in details and details["stock"] <= 0:
        return -1
    return {"high": 0, "medium": 1, "low": 2}.get(severity, 9)


async def answer_milder(session: AsyncSession, item_id: uuid.UUID, severity: str, details: dict | None = None) -> None:
    """A worse stock warning takes the place of the milder one about the same
    item, so the owner never reads "2 days left" next to "out"."""
    if severity == "high":
        milder = [] if urgency(severity, details) < 0 else [Alert.severity != "high"]
        await session.execute(
            update(Alert)
            .where(Alert.related_item_id == item_id, Alert.type.in_(STOCK_ALERTS), Alert.is_acknowledged.is_(False), *milder)
            .values(is_acknowledged=True)
        )


async def _used_lately(session: AsyncSession, item_id: uuid.UUID, since: datetime) -> bool:
    return (
        await session.execute(
            select(StockMovement.id).where(
                StockMovement.item_id == item_id, StockMovement.reason == "sale", StockMovement.created_at >= since
            ).limit(1)
        )
    ).first() is not None


async def check_low_stock_for_item(
    session: AsyncSession, business_id: uuid.UUID, item_id: uuid.UUID, now: datetime | None = None
) -> Alert | None:
    """Post-sale synchronous check. Inserts a low_stock alert when the item
    drops below the configured days-remaining threshold, or is out — unless a
    warning at least as urgent is still unanswered or was already given today
    (no nightly re-spam, no alert-per-sale storms). A milder one never holds a
    more urgent one back."""
    item = await session.get(Item, item_id)
    if item is None:
        return None
    from app.services.catalog import made_to_order_item_ids

    if item_id in await made_to_order_item_ids(session):
        return None  # its ingredients are consumed, not its own stock (audit P0-4)
    reading = await compute_item_velocity(session, item)
    moment = now or datetime.now(timezone.utc)
    days = reading.days_remaining
    if days is None and item.current_stock <= 0 and await _used_lately(session, item_id, moment - timedelta(days=VELOCITY_WINDOW_DAYS)):
        days = Decimal(0)   # an ingredient: recipes use it up, it is never sold itself
    if days is None or days > Decimal(str(get_settings().low_stock_days_threshold)):
        return None
    severity = stock_severity(days)

    # Same subject as the nightly stockout_risk rule (M10-T2), so an item
    # running low is one conversation, not two.
    from app.ai.periods import business_day
    from app.models import Business

    business = await session.get(Business, business_id)
    tz = business.timezone if business is not None else "Asia/Jakarta"
    start_hour = business.day_start_hour if business is not None else 0
    en = business is not None and getattr(business, "language_preference", "id") == "en"
    rule_key = f"stock:{item_id}:{business_day(moment, tz, start_hour).isoformat()}"
    details = {"days_remaining": float(days), "stock": float(item.current_stock), "daily_usage": float(reading.average_daily_usage)}
    as_urgent = [Alert.severity.in_(("high",) if severity == "high" else ("medium", "high"))]
    if urgency(severity, details) < 0:      # out: only an earlier "out" says as much
        as_urgent.append(Alert.details["stock"].astext.cast(Numeric) <= 0)
    existing = (
        await session.execute(
            select(Alert.id).where(
                Alert.related_item_id == item_id,
                Alert.type.in_(STOCK_ALERTS),
                *as_urgent,
                or_(Alert.is_acknowledged.is_(False), Alert.rule_key == rule_key),
            )
        )
    ).first()
    if existing:
        return None

    lang = "en" if en else "id"
    days_s = _fmt_num(days, lang)
    stock_s = _fmt_num(item.current_stock, lang)
    usage_s = _fmt_num(reading.average_daily_usage, lang)
    day_word = "day" if days_s == "1" else "days"
    msg = (
        f"{item.name}: ~{days_s} {day_word} left ({stock_s} {item.unit} on hand, {usage_s}/day). Plan a reorder."
        if en else
        f"{item.name}: sisa ±{days_s} hari ({stock_s} {item.unit}, pakai {usage_s}/hari). Siapkan pesanan ulang."
    )
    if item.current_stock <= 0:
        msg = f"{item.name}: out of stock. Reorder now." if en else f"{item.name}: habis. Pesan ulang sekarang."
    await answer_milder(session, item_id, severity, details)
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
