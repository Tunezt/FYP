"""The owner's daily summary, and on Monday the weekly one too (fin-p1-3, CP1 §1.5).

Proactive alerts only say what went wrong. A quiet day deserves one line as
well, or the owner learns nothing from the bot unless something breaks. Every
number comes from the metric registry — the same ones the dashboard and the
chat answer with — so this message can never disagree with them.

Called from the nightly job after the alerts. Rules, deliberately small:
  * a day with no sales sends no daily summary (a closed day is not news);
  * Monday adds last week (Mon-Sun) against the week before, in the same message;
  * the demo number is never messaged (same guard as alert delivery).
"""
from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.periods import business_day, period_range
from app.core.config import DEMO_OWNER_PHONES, get_settings
from app.metrics import compare_with_previous, compute
from app.models import Business
from app.whatsapp.client import send_template, send_text

logger = logging.getLogger("jobs.summary")

_DAYS = ["Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu", "Minggu"]
_MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"]
_DAYS_EN = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
_MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
_DIVIDER = "─" * 20


def rp(value, lang: str = "id") -> str:
    n = int(Decimal(value or 0).quantize(Decimal("1")))
    sign = "-" if n < 0 else ""
    formatted = f"{sign}Rp {abs(n):,}"
    return formatted if lang == "en" else formatted.replace(",", ".")


def _change(now_value, before, lang: str = "id") -> str:
    """'naik 12%' / 'up 12%' style fragment; empty when there is nothing to compare
    or more went back than came in: "turun 160%" says nothing."""
    now_value, before = Decimal(now_value or 0), Decimal(before or 0)
    if before <= 0 or now_value < 0:
        return ""
    pct = (now_value - before) / before * 100
    if abs(pct) < 1:
        return "flat" if lang == "en" else "sama"
    word = ("up" if pct > 0 else "down") if lang == "en" else ("naik" if pct > 0 else "turun")
    return f"{word} {abs(int(pct.quantize(Decimal('1'))))}%"


def _date(d, lang: str = "id") -> str:
    months = _MONTHS_EN if lang == "en" else _MONTHS
    return f"{d.day} {months[d.month - 1]}"


async def _revenue_and_count(session, business, **window) -> tuple[Decimal, int]:
    revenue = await compute(session, business, "revenue", **window)
    count = await compute(session, business, "transaction_count", **window)
    return Decimal(revenue.value or 0), int(count.value or 0)


async def build_summary(
    session: AsyncSession, business: Business, now: datetime | None = None, late: bool = False
) -> str | None:
    """The message text, or None when there is nothing to report. The session
    must be scoped to the business. `late`: read when that day is no longer "today"."""
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    en = lang == "en"
    days = _DAYS_EN if en else _DAYS
    now = now or datetime.now(timezone.utc)
    today = business_day(now, business.timezone, business.day_start_hour)
    parts: list[str] = []
    _start, end, _ = period_range("today", business.timezone, now=now, day_start_hour=business.day_start_hour)
    until = ""
    if end - now > timedelta(seconds=1):  # still open: the figures are not the whole day's
        clock = now.astimezone(ZoneInfo(business.timezone))
        until = f" · until {clock:%H:%M}" if en else f" · sampai jam {clock:%H.%M}"

    revenue, count = await _revenue_and_count(session, business, period="today", now=now)
    refunded = (await compute(session, business, "refunds_of_earlier_sales", period="today", now=now)).value or Decimal(0)
    from app.services.cancelled_bills import cancelled_bills, pieces, taken_off_paid, worth
    from app.services.cash import paid_to_suppliers

    # Food that went out and was never paid: said also on a day that sold nothing else.
    cancelled = await cancelled_bills(session, since=_start, until=end)
    dishes = await taken_off_paid(session, since=_start, until=end)      # cancelled off bills that were paid
    if count or refunded or cancelled or dishes:
        # Yesterday up to the same hour: the message goes out while the day is still running.
        yest_cmp = await compare_with_previous(session, business, "revenue", period="today", now=now)
        yest = (yest_cmp.previous.value if yest_cmp.previous else 0) or 0
        if en:
            lines = [
                f"*{'Summary of' if late else 'Daily summary,'} {days[today.weekday()]} {_date(today, lang='en')}*",
                f"_{business.name}{until}_",
                "",
                f"> *{rp(revenue, 'en')} from {count} {'order' if count == 1 else 'orders'}*" if count else f"> *{rp(revenue, 'en')}*",
            ]
        else:
            lines = [
                f"*Ringkasan {'' if late else 'hari ini, '}{days[today.weekday()]} {_date(today)}*",
                f"_{business.name}{until}_",
                "",
                f"> *{rp(revenue)} dari {count} transaksi*" if count else f"> *{rp(revenue)}*",
            ]
        if not count:
            lines.append("> No sales yet today" if en else "> Belum ada penjualan hari ini")
        if count and revenue > 0:
            lines.append(f"> Avg {rp(revenue / count, 'en')} per order" if en else f"> Rata-rata {rp(revenue / count)}/transaksi")
        if refunded:
            lines.append(
                f"> Already less a refund of {rp(refunded, 'en')} for sales from earlier days"
                if en else f"> Sudah dikurangi refund {rp(refunded)} dari penjualan hari sebelumnya"
            )
        if cancelled or dishes:
            n, k = len(cancelled), pieces(dishes)
            lost = sum((b.total for b in cancelled), Decimal(0)) + worth(dishes)
            what = []
            if cancelled:
                what.append(f"{n} {'bill' if n == 1 else 'bills'}" if en else f"{n} tagihan")
            if dishes:
                what.append((f"{k} {'item' if k == 1 else 'items'}" if en else f"{k} item")
                            + ((" from other bills" if en else " dari tagihan lain") if cancelled else ""))
            lines.append(
                f"> Cancelled before payment: {' and '.join(what)}, {rp(lost, 'en')} (not in the sales)"
                if en else f"> Dibatalkan sebelum dibayar: {' dan '.join(what)}, {rp(lost)} (tidak masuk penjualan)"
            )
        change = _change(revenue, yest, lang=lang)
        expense = await compute(session, business, "expense_total", period="today", now=now)
        # The same "untung" as the dashboard and the WhatsApp answer. What the goods
        # cost is not taken off again: buying them is already an expense.
        profit = revenue - Decimal(expense.value or 0)
        below = revenue < 0 < yest
        supplier = await paid_to_suppliers(session, _start, end)
        if change or below or expense.value or supplier:
            lines.append("")
        if below:
            lines.append(f"Yesterday at the same time: {rp(yest, 'en')}" if en else f"Kemarin jam yang sama: {rp(yest)}")
        if change:
            if en:
                lines.append(f"Compared to {'the day before' if late else 'yesterday (same time)'}: {change} ({rp(yest, 'en')})")
            else:
                lines.append(f"Dibanding {'hari sebelumnya' if late else 'kemarin jam yang sama'}: {change} ({rp(yest)})")
        if expense.value:
            if en:
                lines.append(f"Expenses: {rp(expense.value, 'en')}")
                lines.append(f"Net profit: *{rp(profit, 'en')}*")
            else:
                lines.append(f"Pengeluaran: {rp(expense.value)}")
                lines.append(f"Laba bersih: *{rp(profit)}*")
        if supplier:
            lines.append(
                f"Paid to suppliers from the drawer: {rp(supplier, 'en')}. It counts as an expense once its receipt is recorded."
                if en else f"Dibayar ke supplier dari laci: {rp(supplier)}. Baru dihitung sebagai pengeluaran kalau notanya dicatat."
            )
        top = await compute(session, business, "top_items_by_revenue", period="today", limit=3, now=now)
        if top.rows:
            prefix = "Best sellers: " if en else "Terlaris: "
            lines.append("")
            lines.append(prefix + " · ".join(f"{r['name']} ({r['quantity']:g})" for r in top.rows))
        parts.append("\n".join(lines))

    if today.weekday() == 0:  # Monday: the week that just ended
        start, end, _ = period_range("last_week", business.timezone, now=now, day_start_hour=business.day_start_hour)
        w_rev, w_count = await _revenue_and_count(session, business, since=start, until=end)
        if w_count:
            p_rev, _ = await _revenue_and_count(session, business, since=start - timedelta(days=7), until=start)
            first = business_day(start, business.timezone, business.day_start_hour)
            last = first + timedelta(days=6)
            w_avg = w_rev / w_count
            if en:
                lines = [
                    f"*Last week's summary, {_date(first, 'en')} - {_date(last, 'en')}*",
                    "",
                    f"> *{rp(w_rev, 'en')} from {w_count} {'order' if w_count == 1 else 'orders'}*",
                ]
            else:
                lines = [
                    f"*Ringkasan minggu lalu, {_date(first)} - {_date(last)}*",
                    "",
                    f"> *{rp(w_rev)} dari {w_count} transaksi*",
                ]
            if w_rev > 0:
                lines.append(f"> Avg {rp(w_avg, 'en')} per order" if en else f"> Rata-rata {rp(w_avg)}/transaksi")
            change = _change(w_rev, p_rev, lang=lang)
            if change:
                lines.append("")
                if en:
                    lines.append(f"Compared to prior week: {change}")
                    lines.append(f"_(Previous week {rp(p_rev, 'en')})_")
                else:
                    lines.append(f"Dibanding minggu sebelumnya: {change}")
                    lines.append(f"_(Minggu sebelumnya {rp(p_rev)})_")
            top = await compute(session, business, "top_items_by_revenue", since=start, until=end, limit=3)
            if top.rows:
                prefix = "Best sellers: " if en else "Terlaris: "
                lines.append("")
                lines.append(prefix + " · ".join(f"{r['name']} ({r['quantity']:g})" for r in top.rows))
            parts.append("\n".join(lines))

    if not parts:
        return None
    footer = (
        "_Reply for a breakdown of sales or expenses._"
        if en else
        "_Balas untuk rincian penjualan atau pengeluaran._"
    )
    return f"\n\n{_DIVIDER}\n\n".join(parts) + f"\n\n{footer}"


async def send_summary(
    session: AsyncSession, business: Business, now: datetime | None = None, late: bool = False
) -> bool:
    """Builds and sends. True when a message went out."""
    if business.owner_phone in DEMO_OWNER_PHONES:
        return False
    text = await build_summary(session, business, now, late)
    if text is None:
        return False
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    settings = get_settings()
    if settings.whatsapp_provider == "gateway":
        # WhatsApp Web has no 24-hour window or templates: plain text is allowed.
        if lang == "en":
            await send_text(business.owner_phone, text, lang="en")
        else:
            await send_text(business.owner_phone, text)
    else:
        # Cloud API: outside the session window only the approved Utility
        # template goes through, so the summary rides in its detail slot.
        flat = " ".join(
            text.replace(f"\n\n{_DIVIDER}\n\n", " | ")
            .replace("\n> ", " · ")
            .replace("> ", "")
            .replace("\n\n", " | ")
            .replace("\n", " ")
            .split()
        )
        await send_template(
            business.owner_phone, settings.whatsapp_alert_template,
            ["summary" if lang == "en" else "ringkasan", business.name, flat],
            language=business.language_preference,
        )
    logger.info("business=%s summary sent", business.id)
    return True
