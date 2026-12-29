"""Getting an alert onto the owner's phone — the one place that does it.

Split out of `app/jobs/nightly.py` (roadmap M15-T1) because the backup job
needs the same path: a failed backup that only appears in a log file is not
"an alert the owner actually sees". Behaviour is unchanged from the nightly's
own delivery, and the nightly still calls it.

Delivery MUST use the approved Utility TEMPLATE: both callers run unprompted
from cron, almost certainly outside the 24-hour session window, where Meta
rejects free-form messages (roadmap §1.9).
"""
from __future__ import annotations

import logging

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import DEMO_OWNER_PHONES, get_settings
from app.models import Alert, Business
from app.services.velocity import STOCK_ALERTS, shown_type
from app.whatsapp.client import send_template

logger = logging.getLogger("jobs.delivery")

MAX_DETAIL_CHARS = 700  # keep well inside Meta's 1024-char template-parameter limit

ALERT_KIND_LABEL = {
    "anomaly": "anomali penjualan", "low_stock": "stok menipis", "margin_drop": "margin turun",
    "stockout_risk": "stok habis sebelum kiriman", "void_rate": "pembatalan kasir", "supplier_price": "harga supplier berubah",
    "backup_failed": "backup gagal",
}
ALERT_KIND_LABEL_EN = {
    "anomaly": "sales anomaly", "low_stock": "low stock", "margin_drop": "margin drop",
    "stockout_risk": "stockout risk", "void_rate": "cashier void rate", "supplier_price": "supplier price change",
    "backup_failed": "backup failed",
}


def surely_not_out(exc: Exception) -> bool:
    """No connection was made, so nothing was sent. Any other broken line may have carried the message."""
    return isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout))


async def deliver_unsent(session: AsyncSession, business: Business) -> int:
    """One template send carrying every alert not yet sent for this business,
    the red ones first and marked. Within a colour the stock warnings come last:
    there can be many of them, and the rest must not be lost behind them. What
    does not fit is counted, with the page that has it. One the owner already
    answered on the dashboard, or that a worse one replaced, is not sent. Marks
    them sent. Returns how many went out. The session must already be scoped to
    the business."""
    if business.owner_phone in DEMO_OWNER_PHONES:
        # demo-1: the demo café's number is made up, so it may belong to someone.
        # Its alerts stay on its dashboard, unsent, and nobody is messaged.
        return 0
    unsent = (
        (
            await session.execute(
                select(Alert)
                .where(Alert.is_sent.is_(False), Alert.is_acknowledged.is_(False))
                .order_by(Alert.severity.desc(), Alert.type.in_(STOCK_ALERTS), Alert.created_at, Alert.message)
            )
        )
        .scalars()
        .all()
    )
    if not unsent:
        return 0

    # One template send per run: {{1}} kind, {{2}} business, {{3}} detail.
    en = getattr(business, "language_preference", "id") == "en"
    labels = ALERT_KIND_LABEL_EN if en else ALERT_KIND_LABEL
    kinds = sorted({
        ("expense anomaly" if en else "anomali pengeluaran")
        if a.type == "anomaly" and a.metric == "daily_expenses"
        else labels.get(shown_type(a), a.type)
        for a in unsent
    })
    detail_lines: list[str] = []
    for alert in unsent:
        line = f"🔴 {alert.message}" if alert.severity == "high" else alert.message
        if sum(len(x) + 2 for x in detail_lines) + len(line) > MAX_DETAIL_CHARS:
            rem = len(unsent) - len(detail_lines)
            detail_lines.append(
                f"(+{rem} more {'alert' if rem == 1 else 'alerts'}, see all on the Alerts page)" if en
                else f"(+{rem} peringatan lain, lihat semua di halaman Peringatan)"
            )
            break
        detail_lines.append(line)

    settings = get_settings()
    try:
        await send_template(
            business.owner_phone,
            settings.whatsapp_alert_template,
            [" & ".join(kinds), business.name, "\n".join(detail_lines)],  # the client makes these "; " for the Cloud template
            language=business.language_preference,
        )
    except httpx.TransportError as exc:
        if surely_not_out(exc):
            raise
        # WhatsApp took it and only the answer is missing. Sending again would say it twice;
        # if it was lost after all, the alerts still stand on the dashboard.
        logger.warning("%d alert(s) of business %s: no answer from WhatsApp, taken as sent", len(unsent), business.id)
    for alert in unsent:
        alert.is_sent = True
    return len(unsent)
