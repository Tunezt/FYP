"""Nightly job — Railway Cron entrypoint: `python -m app.jobs.nightly`

Per business (explicit loop, tenant-scoped transactions, never a cross-tenant
query). What the night found is saved before anything is sent, so WhatsApp being
down costs nothing but the message; unsent alerts go out the next night:
  1. refresh 30-day metric baselines (the cached rolling mean/stddev)
  2. stock-velocity sweep over every item, ingredients too (the same check a sale triggers)
  3. the exception rules over the registry (M10-T1): margin drop, stock-out
     before the next likely delivery, a cashier's void rate, a supplier price
     move, takings and expense anomalies (the z-score rule) — written through
     the alert policy (M10-T2): dedup, same-as-last-week suppression, at most
     five new alerts a night besides the stock warnings
  4. deliver unsent alerts via the approved WhatsApp Utility TEMPLATE
  5. the owner's daily summary, and on Monday last week's (jobs/summary.py,
     fin-p1-3); a failure here never undoes the alerts already sent

Delivery MUST use the template: this job runs unprompted, almost certainly
outside the 24-hour session window, and Meta rejects free-form messages there.

Safety switch: env NIGHTLY_BUSINESS_IDS (comma-separated business ids or owner
phone numbers) limits the whole night to those businesses; unset = all. A phone
survives a demo re-seed, which makes a new business id.

Suggested Railway cron schedule: `30 16 * * *` (= 23:30 WIB, 00:30 WITA). The night is
about the day that is nearly over (WIB) or has just ended (WITA, WIT). A job that starts
hours late speaks about that same day.

Each day's summary is sent once. That a day was said is a row in `request_logs` (channel
`nightly`, path `summary/<day>`), so a second run stays quiet and a night that never ran
is made up for by the next one (siap-wa2).
"""
import asyncio
import logging
import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone

import httpx
from sqlalchemy import func, select

from app.ai.periods import business_day, day_bounds, period_range
from app.core.db import engine, plain_session, tenant_session
from app.models import Alert, Business, RequestLog
from app.jobs.delivery import deliver_unsent, surely_not_out
from app.jobs.rules import run_rules
from app.jobs.summary import send_summary
from app.services.anomaly import refresh_baselines
from app.services.velocity import sweep_stock

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("jobs.nightly")

DAY = timedelta(days=1)
NEARLY_OVER = timedelta(hours=4)  # a day with no more than this left is the day to speak about
LATE_AFTER = timedelta(hours=3)   # from here on it is no longer "today" for the reader
MADE_UP = 3                       # summaries of missed nights, at most
SEND_AGAIN_AFTER = (30, 90)  # seconds: the gateway is usually back within a minute


def moment_of(business: Business, now: datetime | None = None) -> datetime:
    """The moment the night speaks about: now while the business day is nearly over,
    else the last second of the last day that ended, however late the job starts."""
    now = now or datetime.now(timezone.utc)
    start, end, _ = period_range("today", business.timezone, now=now, day_start_hour=business.day_start_hour)
    return now if end - now <= NEARLY_OVER else start - timedelta(seconds=1)


@asynccontextmanager
async def _night(business: Business) -> AsyncIterator:
    """A tenant session that waits for another night job busy with the same cafe."""
    async with tenant_session(business.id) as session:
        await session.execute(select(func.pg_advisory_xact_lock(func.hashtextextended(f"nightly:{business.id}", 0))))
        yield session


async def nightly_pass(session, business: Business, now=None) -> list[Alert]:
    """Everything the night does except sending: baselines, the stock sweep,
    the rules through the policy. Returns the alerts written tonight. Kept
    separate so a test can run a simulated week of it."""
    await refresh_baselines(session, business, now)
    await sweep_stock(session, business.id, now)
    written = await run_rules(session, business, now)
    if written:
        logger.info("business=%s rules fired: %s", business.id, [a.type for a in written])
    return written


async def _send(business: Business, what) -> int:
    """`what(session)` sends one message. Tried again only when it surely did not go out."""
    for wait in (*SEND_AGAIN_AFTER, None):
        try:
            async with _night(business) as session:
                return int(await what(session))
        except httpx.HTTPError as exc:
            refused = surely_not_out(exc) or isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 503
            if wait is None or not refused:
                raise
            logger.warning("WhatsApp is not connected, trying again in %d s", wait)
            await asyncio.sleep(wait)
    return 0


async def _owed(session, business: Business, moment: datetime) -> list[date]:
    """The days whose summary still has to be sent, oldest first, up to the day of `moment`."""
    today = business_day(moment, business.timezone, business.day_start_hour)
    rows = await session.execute(select(RequestLog.path).where(
        RequestLog.channel == "nightly", RequestLog.path.like("summary/%"), RequestLog.created_at >= moment - 14 * DAY,
    ))
    said = {date.fromisoformat(path.removeprefix("summary/")) for path in rows.scalars()}
    if today in said:
        return []
    last = max((d for d in said if d < today), default=today - DAY)
    first = max(last + DAY, today - MADE_UP * DAY)
    return [first + i * DAY for i in range((today - first).days + 1)]


async def _say_day(session, business: Business, day: date, moment: datetime, late: bool) -> bool:
    if day not in await _owed(session, business, moment):
        return False  # another run said it meanwhile
    began, status = time.perf_counter(), "ok"
    try:
        if not await send_summary(session, business, moment, late=late):
            return False
    except httpx.TransportError as exc:
        if surely_not_out(exc):
            raise
        status = "unconfirmed"  # WhatsApp took it, only the answer is missing: not said twice
        logger.warning("Summary %s of business %s: no answer from WhatsApp, taken as sent", day, business.id)
    session.add(RequestLog(
        business_id=business.id, channel="nightly", path=f"summary/{day}", classified_intent="daily_summary",
        latency_ms=int((time.perf_counter() - began) * 1000), status=status,
    ))
    return True


async def process_business(business: Business, now: datetime | None = None) -> int:
    """Runs the full nightly pass for one business; returns alerts delivered."""
    now = now or datetime.now(timezone.utc)
    moment = moment_of(business, now)
    try:
        async with _night(business) as session:
            await nightly_pass(session, business, moment)
    except Exception:       # tonight's new warnings are missing then; the owner still hears about the day
        logger.exception("The night's own work failed for business %s", business.id)
    async with _night(business) as session:
        owed = await _owed(session, business, moment)
    delivered = 0
    try:
        delivered = await _send(business, lambda s: deliver_unsent(s, business))
    except Exception:
        logger.exception("Alerts of business %s are saved but not sent", business.id)
    try:
        for day in owed:
            _start, end = day_bounds(day, business.timezone, business.day_start_hour)
            at = min(moment, end - timedelta(seconds=1))
            await _send(business, lambda s: _say_day(s, business, day, at, late=now - at > LATE_AFTER))
    except Exception:
        logger.exception("Summary failed for business %s", business.id)
    return delivered


def only_listed(businesses: list[Business], raw: str | None) -> list[Business]:
    """Safety switch: NIGHTLY_BUSINESS_IDS (comma-separated business ids or owner
    phone numbers) limits the night, alerts and summaries included, to those
    businesses. Unset or blank = every business. A listed entry that matches
    nothing is logged, never guessed at. A phone keeps matching after the demo
    seed is re-run (new id, same owner_phone)."""
    wanted = {x.strip() for x in (raw or "").split(",") if x.strip()}
    if not wanted:
        return businesses
    kept = [b for b in businesses if str(b.id) in wanted or b.owner_phone in wanted]
    matched = {str(b.id) for b in kept} | {b.owner_phone for b in kept}
    for missing in wanted - matched:
        logger.warning("NIGHTLY_BUSINESS_IDS lists %s, which is not a business", missing)
    return kept


async def main() -> None:
    async with plain_session() as session:
        businesses = (
            (await session.execute(select(Business).order_by(Business.created_at)))
            .scalars()
            .all()
        )
    businesses = only_listed(businesses, os.environ.get("NIGHTLY_BUSINESS_IDS"))
    logger.info("Nightly run: %d business(es)", len(businesses))

    delivered_total = 0
    for business in businesses:
        try:
            delivered_total += await process_business(business)
        except Exception:
            # One tenant's failure must not stop the sweep for the others.
            logger.exception("Nightly pass failed for business %s", business.id)

    logger.info("Nightly run complete: %d alert(s) delivered", delivered_total)
    await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
