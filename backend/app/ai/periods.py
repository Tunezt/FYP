"""Named period → UTC datetime range, computed in the business's timezone and
on the business's day boundary.

"today" for a Jakarta café means Jakarta's today, not the server's — every
period boundary is derived in the business tz, then converted to UTC for
querying timestamptz columns.

A café that closes at 23:30 settles its last bill after midnight, so a
*calendar* day cuts the night in half (roadmap M15-T4). `day_start_hour`
moves the boundary: with 4, the business day runs 04:00 → 04:00 and a sale at
00:15 belongs to the day before, which is the day the owner counted the till
for. Every period is anchored on it — the week starts on the Monday business
day, the month on the 1st at `day_start_hour` — so the pieces still abut with
no gap and no overlap. The default 0 is the plain calendar day.

A business day is named by the date it *starts* on: the day beginning
Monday 04:00 and ending Tuesday 04:00 is Monday.
"""
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

PERIODS = [
    "today",
    "yesterday",
    "this_week",
    "last_week",
    "this_month",
    "last_month",
    "last_7_days",
    "last_30_days",
]

_asked_at: ContextVar[datetime | None] = ContextVar("asked_at", default=None)


@contextmanager
def as_asked_at(moment: datetime | None):
    """Inside this block "today" is the day of `moment`: a question that reached us a day
    late is about the day it was asked."""
    token = _asked_at.set(moment)
    try:
        yield
    finally:
        _asked_at.reset(token)


def moment_asked() -> datetime:
    return _asked_at.get() or datetime.now(timezone.utc)


def _zone(tz_name: str) -> ZoneInfo:
    try:
        return ZoneInfo(tz_name)
    except Exception:
        return ZoneInfo("Asia/Jakarta")


def _hour(day_start_hour: int | None) -> int:
    """Out-of-range or missing means the calendar day. The DDL constrains the
    column to 0..23; this keeps a bad value from silently shifting the books."""
    try:
        h = int(day_start_hour or 0)
    except (TypeError, ValueError):
        return 0
    return h if 0 <= h <= 23 else 0


def business_day(at_utc: datetime, tz_name: str, day_start_hour: int = 0) -> date:
    """The business-local day an instant belongs to. With `day_start_hour = 4`,
    Tuesday 00:15 is Monday."""
    local = at_utc.astimezone(_zone(tz_name))
    return local.date() - timedelta(days=1) if local.hour < _hour(day_start_hour) else local.date()


def day_bounds(day: date, tz_name: str, day_start_hour: int = 0) -> tuple[datetime, datetime]:
    """[start, end) of one business day, in UTC."""
    tz = _zone(tz_name)
    start = datetime.combine(day, time(hour=_hour(day_start_hour)), tzinfo=tz)
    return start.astimezone(timezone.utc), (start + timedelta(days=1)).astimezone(timezone.utc)


def period_range(
    period: str, tz_name: str, now: datetime | None = None, day_start_hour: int = 0, lang: str = "id"
) -> tuple[datetime, datetime, str]:
    """Returns (start_utc_inclusive, end_utc_exclusive, human_label)."""
    tz = _zone(tz_name)
    start_hour = _hour(day_start_hour)
    moment = now or moment_asked()
    today_date = business_day(moment, tz_name, start_hour)
    today = datetime.combine(today_date, time(hour=start_hour), tzinfo=tz)
    en = lang == "en"

    if period == "today":
        start, end, label = today, today + timedelta(days=1), ("today" if en else "hari ini")
    elif period == "yesterday":
        start, end, label = today - timedelta(days=1), today, ("yesterday" if en else "kemarin")
    elif period == "this_week":  # Monday-based, on the business day
        start = today - timedelta(days=today_date.weekday())
        start, end, label = start, start + timedelta(days=7), ("this week (Mon-Sun)" if en else "minggu ini (Sen-Min)")
    elif period == "last_week":
        this_monday = today - timedelta(days=today_date.weekday())
        start, end, label = this_monday - timedelta(days=7), this_monday, ("last week" if en else "minggu lalu")
    elif period == "this_month":
        start = today.replace(day=1)
        end = (start + timedelta(days=32)).replace(day=1)
        label = "this month" if en else "bulan ini"
    elif period == "last_month":
        this_first = today.replace(day=1)
        start = (this_first - timedelta(days=1)).replace(day=1)
        start, end, label = start, this_first, ("last month" if en else "bulan lalu")
    elif period == "last_7_days":
        start, end, label = today - timedelta(days=6), today + timedelta(days=1), ("last 7 days" if en else "7 hari terakhir")
    elif period == "last_30_days":
        start, end, label = today - timedelta(days=29), today + timedelta(days=1), ("last 30 days" if en else "30 hari terakhir")
    else:
        # Unknown period string from the model — default to today rather than
        # erroring the whole conversation; the label makes the fallback visible.
        start, end, label = today, today + timedelta(days=1), ("today" if en else "hari ini")

    return start.astimezone(timezone.utc), end.astimezone(timezone.utc), label


def _month_start(first_of_month: datetime) -> datetime:
    """The 1st of the month before, at the same hour."""
    return (first_of_month - timedelta(days=1)).replace(day=1)


def previous_range(
    period: str, tz_name: str, now: datetime | None = None, day_start_hour: int = 0, lang: str = "id"
) -> tuple[datetime, datetime, str]:
    """The window a period should be compared against: (start_utc, end_utc, label).

    A period still running is compared with the SAME stretch of the one before,
    not all of it: 1-24 Nov against 1-24 Oct, today up to 10:00 against
    yesterday up to 10:00. Setting 24 days of sales against a whole month reads
    as a café in collapse (the Ringkasan said "-69,8%" on 24 Nov). A finished
    period is compared with the whole period before it, equal length."""
    tz = _zone(tz_name)
    moment = now or moment_asked()
    start, end, _ = period_range(period, tz_name, moment, day_start_hour, lang=lang)
    start_l, end_l = start.astimezone(tz), end.astimezone(tz)
    elapsed = min(max(moment - start, timedelta(0)), end - start)
    en = lang == "en"

    if period == "today":
        prev = start_l - timedelta(days=1)
        return prev.astimezone(timezone.utc), (prev + elapsed).astimezone(timezone.utc), ("yesterday (same time)" if en else "kemarin sampai jam yang sama")
    if period == "this_week":
        prev = start_l - timedelta(days=7)
        return prev.astimezone(timezone.utc), (prev + elapsed).astimezone(timezone.utc), ("same period last week" if en else "periode sama minggu lalu")
    if period == "this_month":
        prev = _month_start(start_l)
        return prev.astimezone(timezone.utc), min(prev + elapsed, start_l).astimezone(timezone.utc), ("same period last month" if en else "periode sama bulan lalu")
    if period == "last_month":
        prev = _month_start(start_l)
        return prev.astimezone(timezone.utc), start, ("two months ago" if en else "dua bulan lalu")
    length = end - start
    return start - length, start, ("previous period" if en else "periode sebelumnya")


def pct_change(current, previous) -> float | None:
    """Percent change, one decimal. None when there is no base to compare with.
    Relative to |previous|, so a loss that halves reads as an improvement."""
    if previous is None or float(previous) == 0:
        return None
    return round((float(current or 0) - float(previous)) / abs(float(previous)) * 100, 1)
