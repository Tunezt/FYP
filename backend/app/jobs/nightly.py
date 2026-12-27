"""Nightly job — Railway Cron entrypoint: `python -m app.jobs.nightly`

Per business (explicit loop, tenant-scoped transactions, never a cross-tenant
query). What the night found is saved before anything is sent, so WhatsApp being
down costs nothing but the message; unsent alerts go out the next night:
  1. refresh 30-day metric baselines (the cached rolling mean/stddev)
  2. stock-velocity sweep over every item (the same check a sale triggers)
  3. the exception rules over the registry (M10-T1): margin drop, stock-out
     before the next likely delivery, a cashier's void rate, a supplier price
     move, takings and expense anomalies (the z-score rule) — written through
     the alert policy (M10-T2): dedup, same-as-last-week suppression, at most
     five new alerts a night
  4. deliver unsent alerts via the approved WhatsApp Utility TEMPLATE
  5. the owner's daily summary, and on Monday last week's (jobs/summary.py,
     fin-p1-3); a failure here never undoes the alerts already sent

Delivery MUST use the template: this job runs unprompted, almost certainly
outside the 24-hour session window, and Meta rejects free-form messages there.

Safety switch: env NIGHTLY_BUSINESS_IDS (comma-separated business ids or owner
phone numbers) limits the whole night to those businesses; unset = all. A phone
survives a demo re-seed, which makes a new business id.

Suggested Railway cron schedule: `30 16 * * *` (= 23:30 WIB, 00:30 WITA) so "today"
is a nearly-complete business day. Where that day has only just begun (a cafe in WITA
whose day starts at midnight), the night is about the day that just ended.
"""
import asyncio
import logging
import os
from datetime import datetime, timedelta, timezone

import httpx
from sqlalchemy import select

from app.ai.periods import period_range
from app.core.db import engine, plain_session, tenant_session
from app.models import Alert, Business, Item
from app.jobs.delivery import deliver_unsent
from app.jobs.rules import run_rules
from app.jobs.summary import send_summary
from app.services.anomaly import refresh_baselines
from app.services.velocity import check_low_stock_for_item

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("jobs.nightly")

JUST_BEGUN = timedelta(hours=3)
SEND_AGAIN_AFTER = (30, 90)  # seconds: the gateway is usually back within a minute


def moment_of(business: Business, now: datetime | None = None) -> datetime:
    """The moment the night speaks about: now, or the last second of the day before
    when the business day began less than three hours ago."""
    now = now or datetime.now(timezone.utc)
    start, _end, _ = period_range("today", business.timezone, now=now, day_start_hour=business.day_start_hour)
    return start - timedelta(seconds=1) if now - start < JUST_BEGUN else now


async def nightly_pass(session, business: Business, now=None) -> list[Alert]:
    """Everything the night does except sending: baselines, the stock sweep,
    the rules through the policy. Returns the alerts written tonight. Kept
    separate so a test can run a simulated week of it."""
    await refresh_baselines(session, business, now)
    item_ids = (await session.execute(select(Item.id))).scalars().all()
    for item_id in item_ids:
        await check_low_stock_for_item(session, business.id, item_id)
    written = await run_rules(session, business, now)
    if written:
        logger.info("business=%s rules fired: %s", business.id, [a.type for a in written])
    return written


async def _send(business: Business, what) -> int:
    """`what(session)` sends one message. Tried again only when it surely did not go out."""
    for wait in (*SEND_AGAIN_AFTER, None):
        try:
            async with tenant_session(business.id) as session:
                return int(await what(session))
        except (httpx.ConnectError, httpx.HTTPStatusError) as exc:
            refused = isinstance(exc, httpx.ConnectError) or exc.response.status_code == 503
            if wait is None or not refused:
                raise
            logger.warning("WhatsApp is not connected, trying again in %d s", wait)
            await asyncio.sleep(wait)
    return 0


async def process_business(business: Business, now: datetime | None = None) -> int:
    """Runs the full nightly pass for one business; returns alerts delivered."""
    moment = moment_of(business, now)
    async with tenant_session(business.id) as session:
        await nightly_pass(session, business, moment)
    delivered = 0
    try:
        delivered = await _send(business, lambda s: deliver_unsent(s, business))
    except Exception:
        logger.exception("Alerts of business %s are saved but not sent", business.id)
    try:
        await _send(business, lambda s: send_summary(s, business, moment))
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
