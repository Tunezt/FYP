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

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.models import Alert, Item, Sale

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


def _severity(days_remaining: Decimal) -> str:
    if days_remaining <= 1:
        return "high"
    if days_remaining <= 2:
        return "medium"
    return "low"


async def check_low_stock_for_item(
    session: AsyncSession, business_id: uuid.UUID, item_id: uuid.UUID
) -> Alert | None:
    """Post-sale synchronous check. Inserts a low_stock alert when the item
    drops below the configured days-remaining threshold — unless an
    unacknowledged low_stock alert for this item already exists (no nightly
    re-spam, no alert-per-sale storms)."""
    item = await session.get(Item, item_id)
    if item is None:
        return None
    from app.services.catalog import made_to_order_item_ids

    if item_id in await made_to_order_item_ids(session):
        return None  # its ingredients are consumed, not its own stock (audit P0-4)
    reading = await compute_item_velocity(session, item)
    threshold = Decimal(str(get_settings().low_stock_days_threshold))
    if reading.days_remaining is None or reading.days_remaining > threshold:
        return None

    existing = (
        await session.execute(
            select(Alert.id).where(
                Alert.related_item_id == item_id,
                Alert.type == "low_stock",
                Alert.is_acknowledged.is_(False),
            )
        )
    ).first()
    if existing:
        return None

    # Same subject as the nightly stockout_risk rule (M10-T2), so an item
    # running low is one conversation, not two.
    from app.ai.periods import business_day
    from app.models import Business

    business = await session.get(Business, business_id)
    tz = business.timezone if business is not None else "Asia/Jakarta"
    start_hour = business.day_start_hour if business is not None else 0
    en = business is not None and getattr(business, "language_preference", "id") == "en"
    local_day = business_day(datetime.now(timezone.utc), tz, start_hour).isoformat()
    lang = "en" if en else "id"
    days_s = _fmt_num(reading.days_remaining, lang)
    stock_s = _fmt_num(item.current_stock, lang)
    usage_s = _fmt_num(reading.average_daily_usage, lang)
    day_word = "day" if days_s == "1" else "days"
    msg = (
        f"{item.name}: ~{days_s} {day_word} left ({stock_s} {item.unit} on hand, {usage_s}/day). Plan a reorder."
        if en else
        f"{item.name}: sisa ±{days_s} hari ({stock_s} {item.unit}, pakai {usage_s}/hari). Siapkan pesanan ulang."
    )
    alert = Alert(
        business_id=business_id,
        type="low_stock",
        rule_key=f"stock:{item_id}:{local_day}",
        related_item_id=item_id,
        metric="days_remaining",
        severity=_severity(reading.days_remaining),
        message=msg,
    )
    session.add(alert)
    await session.flush()
    return alert
