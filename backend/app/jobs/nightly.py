"""Nightly job — Railway Cron entrypoint: `python -m app.jobs.nightly`

Per business (explicit loop, each inside its own tenant-scoped transaction —
never a cross-tenant query):
  1. refresh 30-day metric baselines (the cached rolling mean/stddev)
  2. stock-velocity sweep over every item (the same check a sale triggers)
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

Suggested Railway cron schedule: `30 16 * * *` (= 23:30 WIB) so "today" is a
nearly-complete business day for Indonesian tenants. In WITA and WIT that is
already past midnight, so there the night reports on the day that just ended
(`reporting_moment`).
"""
import asyncio
import logging
import os
from datetime import datetime, timedelta, timezone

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


JUST_ENDED = timedelta(hours=3)


def reporting_moment(business: Business, now: datetime | None = None) -> datetime:
    """The moment the night reports on: now, or the last second of the business
    day that ended less than JUST_ENDED ago. Without it a café in WITA would be
    told at 00:30 about the thirty minutes since midnight."""
    now = now or datetime.now(timezone.utc)
    start, _, _ = period_range("today", business.timezone, now=now, day_start_hour=business.day_start_hour)
    return start - timedelta(seconds=1) if now - start < JUST_ENDED else now


async def nightly_pass(session, business: Business, now=None) -> list[Alert]:
    """Everything the night does except sending: baselines, the stock sweep,
    the rules through the policy. Returns the alerts written tonight. Kept
    separate so a test can run a simulated week of it."""
    await refresh_baselines(session, business)
    item_ids = (await session.execute(select(Item.id))).scalars().all()
    for item_id in item_ids:
        await check_low_stock_for_item(session, business.id, item_id, now)
    written = await run_rules(session, business, now)
    if written:
        logger.info("business=%s rules fired: %s", business.id, [a.type for a in written])
    return written


async def process_business(business: Business) -> int:
    """Runs the full nightly pass for one business; returns alerts delivered."""
    moment = reporting_moment(business)
    async with tenant_session(business.id) as session:
        await nightly_pass(session, business, moment)
        delivered = await deliver_unsent(session, business)
        try:
            async with session.begin_nested():  # a failure rolls back only the summary's reads
                await send_summary(session, business, moment)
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
