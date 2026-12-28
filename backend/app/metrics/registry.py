"""The metric registry (roadmap M9-T1).

A metric is declared once — name, Indonesian and English description, the
unit of its value, the dimensions it can be sliced by, the time grains it
supports — and implemented once. The assistant's tools (M9-T2) and the
dashboard (M9-T3) both call `compute`, so they cannot disagree: there is no
second copy of the arithmetic to drift.

Two kinds of grain:

  period    the metric is a sum or ratio over [since, until) — a named
            period from app.ai.periods, or a custom range
  instant   the metric describes the state now (stock on hand, days
            remaining) and ignores the window

A metric returns a single `value` (rupiah, count, pct, …) and/or `rows` for
list-shaped metrics (top items, stock per item, revenue by hour). Unknown
metric names raise `MetricNotFound`, never guess.
"""
from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from decimal import Decimal
from typing import Any, Awaitable, Callable

from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.periods import PERIODS, pct_change, period_range, previous_range
from app.models import Business

UNITS = ("rupiah", "count", "pct", "qty", "days", "hour", "list")
GRAINS = ("period", "instant")
DIMENSIONS = ("item", "supplier", "customer")


class MetricNotFound(Exception):
    def __init__(self, name: str):
        self.name = name
        super().__init__(name)


class MetricArgumentInvalid(Exception):
    """`code`: period, range, dimension."""

    def __init__(self, code: str, detail: str = ""):
        self.code = code
        self.detail = detail
        super().__init__(f"{code}:{detail}")


@dataclass(frozen=True)
class MetricContext:
    business: Business
    since: datetime
    until: datetime
    period: str | None = None          # the named period, when one was used
    period_label: str = ""
    item_id: uuid.UUID | None = None   # the `item` dimension
    supplier_id: uuid.UUID | None = None
    customer_id: uuid.UUID | None = None
    limit: int = 5
    now: datetime | None = None

    @property
    def tz(self) -> str:
        return self.business.timezone


@dataclass
class MetricResult:
    name: str
    unit: str
    value: Decimal | int | None = None
    rows: list[dict[str, Any]] = field(default_factory=list)
    totals: dict[str, int] = field(default_factory=dict)   # over the whole period, when `rows` holds only the first ones
    since: datetime | None = None
    until: datetime | None = None
    period: str | None = None
    period_label: str = ""
    note: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "name": self.name, "unit": self.unit,
            "value": (float(self.value) if isinstance(self.value, Decimal) else self.value),
            "rows": self.rows, "since": self.since, "until": self.until,
            "period": self.period, "period_label": self.period_label, "note": self.note,
        }


Implementation = Callable[[AsyncSession, MetricContext], Awaitable[MetricResult]]


@dataclass(frozen=True)
class MetricSpec:
    name: str
    description_id: str
    description_en: str
    unit: str
    grains: tuple[str, ...] = ("period",)
    dimensions: tuple[str, ...] = ()
    implementation: Implementation | None = None

    def __post_init__(self) -> None:
        assert self.unit in UNITS, self.unit
        assert self.grains and all(g in GRAINS for g in self.grains), self.grains
        assert all(d in DIMENSIONS for d in self.dimensions), self.dimensions
        assert self.description_id.strip() and self.description_en.strip(), self.name

    @property
    def is_instant(self) -> bool:
        return self.grains == ("instant",)

    def describe(self) -> dict[str, Any]:
        return {
            "name": self.name, "description_id": self.description_id, "description_en": self.description_en,
            "unit": self.unit, "grains": list(self.grains), "dimensions": list(self.dimensions),
        }


REGISTRY: dict[str, MetricSpec] = {}


def metric(name: str, *, description_id: str, description_en: str, unit: str,
           grains: tuple[str, ...] = ("period",), dimensions: tuple[str, ...] = ()):
    """Declare a metric and bind its one implementation. Declaring a name
    twice is a programming error, not an override."""

    def register(fn: Implementation) -> Implementation:
        if name in REGISTRY:
            raise RuntimeError(f"metric {name!r} is already registered")
        REGISTRY[name] = MetricSpec(
            name=name, description_id=description_id, description_en=description_en, unit=unit,
            grains=grains, dimensions=dimensions, implementation=fn,
        )
        return fn

    return register


def list_metrics() -> list[MetricSpec]:
    return [REGISTRY[k] for k in sorted(REGISTRY)]


def get_metric(name: str) -> MetricSpec:
    spec = REGISTRY.get((name or "").strip())
    if spec is None:
        raise MetricNotFound(name)
    return spec


def resolve_window(
    business: Business, *, period: str | None = None, since: datetime | None = None,
    until: datetime | None = None, now: datetime | None = None,
) -> tuple[datetime, datetime, str | None, str]:
    """A named period in the business's timezone, or an explicit [since, until)."""
    if period:
        if period not in PERIODS:
            raise MetricArgumentInvalid("period", period)
        lang = getattr(business, "language_preference", "id") or "id"
        start, end, label = period_range(period, business.timezone, now=now, day_start_hour=business.day_start_hour, lang=lang)
        return start, end, period, label
    if since is None or until is None:
        raise MetricArgumentInvalid("range", "since and until are required without a period")
    # A time without a zone is on the server's clock: so the database reads it too.
    if until.astimezone() <= since.astimezone():
        raise MetricArgumentInvalid("range", "until must be after since")
    return since, until, None, ""


def local_day_windows(business: Business, days: int, *, now: datetime | None = None) -> list[tuple[str, datetime, datetime]]:
    """The last `days` business days, oldest first, as
    (YYYY-MM-DD, since_utc, until_utc). Each is keyed by the date it starts on,
    so under `day_start_hour = 4` the window labelled 2026-09-03 runs from
    03/09 04:00 to 04/09 04:00 (M15-T4)."""
    from datetime import timedelta

    today_start, today_end, _ = period_range(
        "today", business.timezone, now=now, day_start_hour=business.day_start_hour
    )
    out = []
    for offset in range(days - 1, -1, -1):
        start, end = today_start - timedelta(days=offset), today_end - timedelta(days=offset)
        out.append((start.astimezone(ZoneInfo(business.timezone)).date().isoformat(), start, end))
    return out


def local_month_windows(business: Business, months: int, *, now: datetime | None = None) -> list[tuple[str, datetime, datetime]]:
    """The last `months` business-local calendar months, oldest first, as
    (YYYY-MM, since_utc, until_utc)."""
    from datetime import timedelta

    tz = ZoneInfo(business.timezone)
    this_start, this_end, _ = period_range(
        "this_month", business.timezone, now=now, day_start_hour=business.day_start_hour
    )
    starts = [this_start.astimezone(tz)]
    for _ in range(months - 1):
        # `hour` is the month's own start hour, not 0: under M15-T4 a month runs
        # from the 1st at `day_start_hour` to the next 1st at the same hour.
        prev = (starts[0] - timedelta(days=1)).replace(
            day=1, hour=this_start.astimezone(tz).hour, minute=0, second=0, microsecond=0
        )
        starts.insert(0, prev)
    out = []
    for i, start in enumerate(starts):
        end = starts[i + 1] if i + 1 < len(starts) else this_end.astimezone(tz)
        out.append((start.strftime("%Y-%m"), start.astimezone(timezone.utc), end.astimezone(timezone.utc)))
    return out


# A bucketed form of a metric: one grouped query over n equal, back-to-back
# windows starting at `start`, returning one value per window. Optional, and
# only ever an optimisation of `series` — it must equal `compute` per window,
# which tests/test_metric_series.py checks against the real implementation.
Buckets = Callable[[AsyncSession, datetime, timedelta, int], Awaitable[list[Any]]]
SERIES_BUCKETS: dict[str, Buckets] = {}


def series_buckets(name: str):
    def register(fn: Buckets) -> Buckets:
        if name in SERIES_BUCKETS:
            raise RuntimeError(f"series buckets for {name!r} are already registered")
        SERIES_BUCKETS[name] = fn
        return fn

    return register


def _back_to_back(windows: list[tuple[str, datetime, datetime]]):
    """The shared width when every window is the same width and each starts
    where the last ended; None otherwise (months, gaps, overlaps)."""
    if not windows:
        return None
    width = windows[0][2] - windows[0][1]
    for i, (_key, since, until) in enumerate(windows):
        if until - since != width or (i and since != windows[i - 1][2]):
            return None
    return width


async def series(
    session: AsyncSession, business: Business, name: str, windows: list[tuple[str, datetime, datetime]], **kw,
) -> list[tuple[str, MetricResult]]:
    """One metric over many windows — the dashboard's charts. The same
    implementation as a single `compute`, so a bar and a WhatsApp answer for
    the same day are the same number.

    A 90-day chart used to be 90 round trips per metric. For metrics with a
    bucketed form and back-to-back windows (the daily charts) it is one."""
    spec = get_metric(name)
    fast = SERIES_BUCKETS.get(spec.name)
    width = _back_to_back(windows) if fast is not None and not kw else None
    if width is None:
        return [(key, await compute(session, business, name, since=since, until=until, **kw)) for key, since, until in windows]
    values = await fast(session, windows[0][1], width, len(windows))
    return [
        (key, MetricResult(name=spec.name, unit=spec.unit, value=value, since=since, until=until))
        for (key, since, until), value in zip(windows, values)
    ]


async def compute(
    session: AsyncSession, business: Business, name: str, *, period: str | None = None,
    since: datetime | None = None, until: datetime | None = None, item_id: uuid.UUID | None = None,
    supplier_id: uuid.UUID | None = None, customer_id: uuid.UUID | None = None,
    limit: int = 5, now: datetime | None = None,
) -> MetricResult:
    """The one entry point. Instant metrics ignore the window (and accept none)."""
    spec = get_metric(name)
    for dim, given in (("item", item_id), ("supplier", supplier_id), ("customer", customer_id)):
        if given is not None and dim not in spec.dimensions:
            raise MetricArgumentInvalid("dimension", f"{name} has no {dim} dimension")
    dims = dict(item_id=item_id, supplier_id=supplier_id, customer_id=customer_id, limit=limit)
    lang = getattr(business, "language_preference", "id") or "id"
    if spec.is_instant:
        moment = now or datetime.now(timezone.utc)
        ctx = MetricContext(business=business, since=moment, until=moment, period=None,
                            period_label="now" if lang == "en" else "sekarang", now=moment, **dims)
    else:
        start, end, named, label = resolve_window(business, period=period, since=since, until=until, now=now)
        ctx = MetricContext(business=business, since=start, until=end, period=named, period_label=label, now=now, **dims)
    result = await spec.implementation(session, ctx)  # type: ignore[misc]
    result.name = spec.name
    result.unit = spec.unit
    result.since, result.until, result.period, result.period_label = ctx.since, ctx.until, ctx.period, ctx.period_label
    return result


@dataclass
class Comparison:
    """A metric for a period beside the same stretch of the one before it."""
    current: MetricResult
    previous: MetricResult | None   # None: the earlier stretch is empty (a day that has only just begun)
    label: str                      # what the earlier stretch is, e.g. "periode sama bulan lalu"

    @property
    def pct(self) -> float | None:
        if self.previous is None or (self.current.name == "revenue" and (self.previous.value or 0) <= 0):
            return None   # sales up from below zero (a day of refunds) is not a percentage
        return pct_change(self.current.value, self.previous.value)


async def compare_with_previous(
    session: AsyncSession, business: Business, name: str, *, period: str, now: datetime | None = None,
) -> Comparison:
    """THE rule for "vs before", used by the dashboard tiles, the assistant's
    tools and the daily summary: a period still running is set against the same
    stretch of the previous one (1-24 Nov vs 1-24 Oct, today until now vs
    yesterday until the same hour), never against the whole of it."""
    current = await compute(session, business, name, period=period, now=now)
    lang = getattr(business, "language_preference", "id") or "id"
    since, until, label = previous_range(period, business.timezone, now, business.day_start_hour, lang=lang)
    previous = await compute(session, business, name, since=since, until=until) if until > since else None
    return Comparison(current=current, previous=previous, label=label)
