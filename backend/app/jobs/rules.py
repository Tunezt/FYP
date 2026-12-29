"""Exception rules over the metric registry (roadmap M10-T1).

The nightly job stops computing anything itself: every rule reads the
registry, decides whether a condition holds, and writes at most one alert per
(rule, subject, local day) — the `rule_key`. Running a rule twice on the same
data writes nothing the second time, which is what lets M10-T2 build real
deduplication and rate limiting on top.

Rules and their thresholds (deterministic; the model only narrates):

  margin_drop      gross margin over the last 7 days is at least
                   MARGIN_DROP_POINTS below the margin of the 30 days before
                   that, with enough revenue in both windows to mean anything
  stockout_risk    an item's days remaining (locked velocity formula) is
                   shorter than the next likely delivery — the typical gap
                   between that item's last goods receipts, or
                   DEFAULT_DELIVERY_DAYS when it has none
  void_rate        one cashier voided at least VOID_MIN voids and
                   VOID_RATE_MIN of their orders in the last 30 days, and at
                   least VOID_RATE_MULTIPLE times the rest of the team's rate
  supplier_price   the last price paid for an item to a supplier, bought
                   within the last day, moved at least PRICE_MOVE_PCT from the
                   price before it
  takings_anomaly  today's revenue is more than Z_THRESHOLD standard
                   deviations from the 30-day daily mean (the z-score rule,
                   rebuilt on the registry's daily series), counted from the
                   first sale in those days and with MIN_SELLING_DAYS at least

Every threshold is a module constant so a test can manufacture the condition
exactly; every message is Indonesian. Writing goes through `alert_policy`
(M10-T2): dedup by rule_key, suppress a subject alerted in the last week,
at most MAX_NEW_PER_NIGHT new alerts a night besides the stock warnings.
"""
from __future__ import annotations

import statistics
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.periods import business_day, period_range
from app.metrics import compute, local_day_windows, series
from app.models import Alert, Business, GoodsReceipt, GoodsReceiptLine, Item, Order, Staff
from app.services.velocity import REORDER, STOCK_ALERTS, stock_severity, stock_text

MARGIN_DROP_POINTS = Decimal(10)      # percentage points
MARGIN_MIN_REVENUE = Decimal(500000)  # per window, or the margin is noise
DEFAULT_DELIVERY_DAYS = 7
VOID_MIN = 3
VOID_RATE_MIN = 0.10
VOID_RATE_MULTIPLE = 2.0
VOID_MIN_ORDERS = 10
PRICE_MOVE_PCT = 10.0
Z_THRESHOLD = 3.0
BASELINE_DAYS = 30

MIN_SELLING_DAYS = 7

@dataclass
class RuleAlert:
    type: str
    rule_key: str
    severity: str
    message: str
    metric: str | None = None
    related_item_id: uuid.UUID | None = None
    details: dict[str, Any] | None = None


def _lang(business: Business) -> str:
    return "en" if getattr(business, "language_preference", "id") == "en" else "id"


def _num(v, lang: str = "id", decimals: int = 1) -> str:
    d = Decimal(str(v))
    if d and abs(d) < 1:
        # Below 1, keep two significant digits so 0.03 kg never reads as "0".
        decimals = min(6, max(decimals, 1 - d.adjusted()))
    text = f"{d:.{decimals}f}".rstrip("0").rstrip(".")
    if text in ("", "-0"):
        text = "0"
    return text if lang == "en" else text.replace(".", ",")


def _rp(v, lang: str = "id") -> str:
    n = float(v)
    sign = "-" if n < 0 else ""
    formatted = f"{sign}Rp {abs(n):,.0f}"
    return formatted if lang == "en" else formatted.replace(",", ".")


def local_day(business: Business, now: datetime | None = None) -> str:
    """The business day a rule fired on — the dedup key's date half. Honours
    `day_start_hour` (M15-T4), so a job that runs at 00:30 does not open a
    second day's worth of alerts for the night it is still reporting on."""
    moment = now or datetime.now(timezone.utc)
    return business_day(moment, business.timezone, business.day_start_hour).isoformat()




# ── the rules ────────────────────────────────────────────────────────────────


async def rule_margin_drop(session: AsyncSession, business: Business, now: datetime | None = None) -> list[RuleAlert]:
    moment = now or datetime.now(timezone.utc)
    today_start, today_end, _ = period_range(
        "today", business.timezone, now=moment, day_start_hour=business.day_start_hour
    )
    recent_since = today_start - timedelta(days=6)
    before_since = recent_since - timedelta(days=30)
    recent = await compute(session, business, "gross_margin_pct", since=recent_since, until=today_end)
    before = await compute(session, business, "gross_margin_pct", since=before_since, until=recent_since)
    rev_recent = await compute(session, business, "revenue", since=recent_since, until=today_end)
    rev_before = await compute(session, business, "revenue", since=before_since, until=recent_since)
    if recent.value is None or before.value is None:
        return []
    if (rev_recent.value or 0) < MARGIN_MIN_REVENUE or (rev_before.value or 0) < MARGIN_MIN_REVENUE:
        return []
    drop = Decimal(before.value) - Decimal(recent.value)
    if drop < MARGIN_DROP_POINTS:
        return []
    lang = _lang(business)
    en = lang == "en"
    recent_s = _num(recent.value, lang)
    drop_s = _num(drop, lang)
    before_s = _num(before.value, lang)
    msg = (
        f"7-day gross margin is {recent_s}% (down {drop_s} points from {before_s}% over the prior 30 days). Review ingredient costs or menu prices."
        if en else
        f"Margin kotor 7 hari {recent_s}% (turun {drop_s} poin dari {before_s}% pada 30 hari sebelumnya). Cek harga bahan atau harga jual."
    )
    return [RuleAlert(
        type="margin_drop", rule_key=f"margin_drop:{local_day(business, moment)}", metric="gross_margin_pct",
        severity="high" if drop >= 2 * MARGIN_DROP_POINTS else "medium",
        message=msg,
        details={"recent_pct": float(recent.value), "before_pct": float(before.value), "drop_points": float(drop)},
    )]


async def _typical_delivery_days(session: AsyncSession, item_id: uuid.UUID) -> int:
    return (await typical_delivery_days(session, [item_id]))[item_id]


async def typical_delivery_days(session: AsyncSession, item_ids: list[uuid.UUID]) -> dict[uuid.UUID, int]:
    """Median gap between each item's last goods receipts, or the default."""
    last = (
        select(GoodsReceiptLine.item_id, GoodsReceipt.received_at,
               func.row_number().over(partition_by=GoodsReceiptLine.item_id, order_by=GoodsReceipt.received_at.desc()).label("n"))
        .join(GoodsReceipt, GoodsReceiptLine.receipt_id == GoodsReceipt.id)
        .where(GoodsReceiptLine.item_id.in_(item_ids)).subquery()
    )
    dates: dict[uuid.UUID, list] = {}
    for item_id, at in (await session.execute(
        select(last.c.item_id, last.c.received_at).where(last.c.n <= 6).order_by(last.c.item_id, last.c.n)
    )).all():
        dates.setdefault(item_id, []).append(at)

    def typical(d: list) -> int:
        if len(d) < 2:
            return DEFAULT_DELIVERY_DAYS
        return max(1, int(round(statistics.median((d[i] - d[i + 1]).total_seconds() / 86400 for i in range(len(d) - 1)))))

    return {i: typical(dates.get(i, [])) for i in item_ids}


async def rule_stockout_risk(session: AsyncSession, business: Business, now: datetime | None = None) -> list[RuleAlert]:
    moment = now or datetime.now(timezone.utc)
    reading = await compute(session, business, "stock_days_remaining", now=moment)
    found: list[RuleAlert] = []
    lang = _lang(business)
    en = lang == "en"
    horizons = await typical_delivery_days(session, [r["item_id"] for r in reading.rows if r["days_remaining"] is not None])
    for r in reading.rows:
        days = r["days_remaining"]
        if days is None:
            continue
        horizon = horizons[r["item_id"]]
        if days >= horizon:
            continue
        days_s = _num(days, lang)
        stock_s = stock_text(r["stock"], lang)
        usage_s = _num(r["daily_usage"], lang)
        day_word = "day" if days_s == "1" else "days"
        severity = stock_severity(days)
        act = REORDER[lang][severity]
        msg = (
            f"{r['name']}: runs out in ~{days_s} {day_word} ({stock_s} {r['unit']}, uses {usage_s}/day); deliveries usually take {horizon} days. {act}"
            if en else
            f"{r['name']}: sisa ±{days_s} hari ({stock_s} {r['unit']}, pakai {usage_s}/hari); kiriman biasa {horizon} hari. {act}"
        )
        if r["stock"] <= 0:
            msg = f"{r['name']}: out of stock. {act}" if en else f"{r['name']}: habis. {act}"
        found.append(RuleAlert(
            type="stockout_risk", rule_key=f"stock:{r['item_id']}:{local_day(business, moment)}", metric="days_remaining",
            related_item_id=r["item_id"], severity=severity,
            message=msg,
            details={"days_remaining": days, "delivery_days": horizon, "stock": r["stock"], "daily_usage": r["daily_usage"]},
        ))
    return found


async def rule_void_rate(session: AsyncSession, business: Business, now: datetime | None = None) -> list[RuleAlert]:
    """Paid bills that were voided, and bills cancelled before payment that the
    kitchen had. All of them stand in Penjualan, under this cashier's name."""
    from app.services.cancelled_bills import IS_A_BILL, MOMENT, OPENED_BEFORE, PERSON

    moment = now or datetime.now(timezone.utc)
    since = moment - timedelta(days=30)
    rows = (await session.execute(
        select(Staff.id, Staff.name, func.count(Order.id), func.count(Order.id).filter(Order.status == "voided"))
        .join(Order, PERSON == Staff.id)
        .where(Order.sold_at >= since - OPENED_BEFORE, MOMENT >= since, IS_A_BILL).group_by(Staff.id, Staff.name)
    )).all()
    if not rows:
        return []
    total_orders = sum(int(n) for _i, _n, n, _v in rows)
    total_voids = sum(int(v) for _i, _n, _o, v in rows)
    found: list[RuleAlert] = []
    en = _lang(business) == "en"
    for staff_id, name, n_orders, n_voids in rows:
        n_orders, n_voids = int(n_orders), int(n_voids)
        if n_orders < VOID_MIN_ORDERS or n_voids < VOID_MIN:
            continue
        rate = n_voids / n_orders
        others_orders, others_voids = total_orders - n_orders, total_voids - n_voids
        others_rate = (others_voids / others_orders) if others_orders else 0.0
        if rate < VOID_RATE_MIN or (others_rate > 0 and rate < VOID_RATE_MULTIPLE * others_rate):
            continue
        others_s = "<1%" if 0 < others_rate < 0.005 else f"{others_rate:.0%}"
        msg = (
            f"{name} voided {n_voids} of {n_orders} orders in 30 days ({rate:.0%}; other cashiers {others_s}). Review void reasons in Sales."
            if en else
            f"{name} membatalkan {n_voids} dari {n_orders} transaksi dalam 30 hari ({rate:.0%}; kasir lain {others_s}). Cek alasan batal di halaman Penjualan."
        )
        found.append(RuleAlert(
            type="void_rate", rule_key=f"void_rate:{staff_id}:{local_day(business, moment)}", metric="void_rate",
            severity="high" if rate >= 2 * VOID_RATE_MIN else "medium",
            message=msg,
            details={"staff_id": str(staff_id), "voids": n_voids, "orders": n_orders, "rate": round(rate, 3), "others_rate": round(others_rate, 3)},
        ))
    return found


async def rule_supplier_price(session: AsyncSession, business: Business, now: datetime | None = None) -> list[RuleAlert]:
    moment = now or datetime.now(timezone.utc)
    prices = await compute(session, business, "supplier_prices", now=moment)
    found: list[RuleAlert] = []
    lang = _lang(business)
    en = lang == "en"
    for r in prices.rows:
        if r["previous_price"] is None or r["change_pct"] is None:
            continue
        if r["last_bought_at"] < moment - timedelta(days=1):
            continue
        if abs(r["change_pct"]) < PRICE_MOVE_PCT:
            continue
        pct_s = _num(abs(r["change_pct"]), lang)
        if en:
            direction = "up" if r["change_pct"] > 0 else "down"
            action = "Compare suppliers or review menu margins." if r["change_pct"] > 0 else "Confirm the lower price holds on your next order."
            msg = f"{r['item']} price from {r['supplier'] or 'supplier'} {direction} {pct_s}%: {_rp(r['previous_price'], 'en')} → {_rp(r['last_price'], 'en')}/{r['unit']}. {action}"
        else:
            direction = "naik" if r["change_pct"] > 0 else "turun"
            action = "Bandingkan supplier lain atau cek margin menu." if r["change_pct"] > 0 else "Pastikan harga baru berlaku untuk pesanan berikutnya."
            msg = f"Harga {r['item']} dari {r['supplier'] or 'supplier'} {direction} {pct_s}%: {_rp(r['previous_price'])} → {_rp(r['last_price'])}/{r['unit']}. {action}"
        found.append(RuleAlert(
            type="supplier_price", rule_key=f"supplier_price:{r['item_id']}:{r['supplier_id']}:{local_day(business, moment)}", metric="supplier_price",
            related_item_id=r["item_id"], severity="medium",
            message=msg,
            details={"supplier_id": str(r["supplier_id"]), "last_price": r["last_price"], "previous_price": r["previous_price"], "change_pct": r["change_pct"]},
        ))
    return found


_ANOMALY_SERIES = (
    ("daily_revenue", "revenue", "Penjualan", "Sales"),
    ("daily_expenses", "expense_total", "Pengeluaran", "Expenses"),
)


async def rule_takings_anomaly(session: AsyncSession, business: Business, now: datetime | None = None) -> list[RuleAlert]:
    """The 30-day z-score on the registry's daily series — revenue and
    recorded expenses (the two the legacy detector watched), one alert each.
    Days before the first sale in those 30 were no days of Rp 0: the cafe was not
    open. With fewer than MIN_SELLING_DAYS there is nothing normal to compare with."""
    moment = now or datetime.now(timezone.utc)
    windows = local_day_windows(business, BASELINE_DAYS + 1, now=moment)
    from app.jobs.summary import _DAYS, _DAYS_EN, _date

    lang = _lang(business)
    en = lang == "en"
    day = business_day(moment, business.timezone, business.day_start_hour)
    day_name = f"{(_DAYS_EN if en else _DAYS)[day.weekday()]} {_date(day, lang=lang)}"
    found: list[RuleAlert] = []
    opened = None
    for metric_name, registry_metric, label_id, label_en in _ANOMALY_SERIES:       # sales first: they say when the cafe opened
        daily = await series(session, business, registry_metric, windows)
        history = [float(r.value or 0) for _k, r in daily[:-1]]
        today = float(daily[-1][1].value or 0)
        if opened is None:
            sold = [i for i, value in enumerate(history) if value > 0]
            if len(sold) < MIN_SELLING_DAYS:
                return []
            opened = sold[0]
        history = history[opened:]
        mean, stddev = statistics.fmean(history), statistics.stdev(history)
        if stddev <= 0:
            continue
        z = (today - mean) / stddev
        if abs(z) <= Z_THRESHOLD:
            continue
        refunded = (
            (await compute(session, business, "refunds_of_earlier_sales", since=windows[-1][1], until=windows[-1][2])).value
            if metric_name == "daily_revenue" and z < 0 else 0
        )
        if en:
            direction = "above" if z > 0 else "below"
            if metric_name == "daily_revenue":
                action = "Check top sellers and restock for tomorrow." if z > 0 else "Check ended promos, weather, or till issues."
            else:
                action = "Review expense receipts in Finances." if z > 0 else "Confirm all purchase receipts were logged."
            if refunded:
                action = f"That includes a refund of {_rp(refunded, 'en')} for earlier sales."
            msg = f"{label_en} on {day_name} {_rp(today, 'en')} — well {direction} normal ({len(history)}-day average {_rp(mean, 'en')}/day). {action}"
        else:
            direction = "di atas" if z > 0 else "di bawah"
            if metric_name == "daily_revenue":
                action = "Cek menu terlaris dan stok untuk besok." if z > 0 else "Cek promo berakhir atau kendala di kasir."
            else:
                action = "Cek nota belanja di halaman Keuangan." if z > 0 else "Pastikan semua nota belanja sudah tercatat."
            if refunded:
                action = f"Itu sudah dikurangi refund {_rp(refunded)} dari penjualan hari sebelumnya."
            msg = f"{label_id} {day_name} {_rp(today)} — jauh {direction} normal (rata-rata {len(history)} hari {_rp(mean)}/hari). {action}"
        found.append(RuleAlert(
            type="anomaly", rule_key=f"anomaly:{metric_name}:{local_day(business, moment)}", metric=metric_name,
            severity="high" if abs(z) > 4 else "medium",
            # The day by name, not "hari ini": the alert is read the next morning too (fin-demo-walk).
            message=msg,
            details={"today": today, "mean": round(mean, 2), "stddev": round(stddev, 2), "z": round(z, 2)},
        ))
    return found


RULES = (rule_margin_drop, rule_stockout_risk, rule_void_rate, rule_supplier_price, rule_takings_anomaly)


async def collect_findings(session: AsyncSession, business: Business, now: datetime | None = None) -> list[RuleAlert]:
    found: list[RuleAlert] = []
    for rule in RULES:
        found.extend(await rule(session, business, now))
    return found


async def run_rules(session: AsyncSession, business: Business, now: datetime | None = None) -> list[Alert]:
    """Every rule, one pass, through the alert policy; returns what was written."""
    from app.jobs.alert_policy import apply_policy

    found = await collect_findings(session, business, now)
    # As a till does: write about an item only while holding it. The night holds nearly all of these
    # already (velocity.sweep_stock) and does not wait for the rest: a till that is selling one now
    # tells about it itself, and the next night looks again.
    items = {f.related_item_id for f in found if f.type in STOCK_ALERTS and f.related_item_id}
    if items:
        held = set((await session.execute(
            select(Item.id).where(Item.id.in_(items)).order_by(Item.id).with_for_update(key_share=True, skip_locked=True))).scalars())
        found = [f for f in found if f.type not in STOCK_ALERTS or f.related_item_id not in items - held]
    result = await apply_policy(session, business, found, now=now)
    return result.written
