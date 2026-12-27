"""PIN brute-force protection (roadmap M15-T12).

A 4-digit PIN is 10,000 combinations. The threat is not a stranger on the
internet — it is the person holding the tablet all shift, who wants to void
their own sales and keep the cash, and who can script the pad and have the
owner's PIN inside an hour. The pairing link is a bearer URL too, so anyone who
has ever seen it can replay `/pos/login` from their own phone.

**The design is shaped by one constraint: a café cannot have its till locked
during a rush.** A guard that protects the money by stopping trade is a denial
of service the owner switches off within a week, and then nothing is protected.
So this is an escalating *cooldown*, not a lock:

  * failures are counted per subject in a rolling window (`WINDOW`), and a gap
    longer than the window starts the count again from zero;
  * the first few failures cost nothing at all — a busy till that fat-fingers a
    PIN twice is never slowed down;
  * a correct PIN deletes the counter immediately;
  * the owner can clear any cooldown from the dashboard and can see the attempts;
  * every failure is written to `request_logs`, so a pattern is visible after
    the fact even when no cooldown was ever reached.

Three subjects, counted separately because they are three different questions:

  `pos_login`   one staff member's own PIN. The roadmap's thresholds: 5 → 30s,
                10 → 2 min, 20 → 15 min.
  `pos_device`  a whole device generation (M15-T8), which catches somebody
                spraying five guesses each across ten staff and never tripping
                any single person's counter. Deliberately far more forgiving,
                because three cashiers mistyping in one rush must not slow the
                till down.
  `manager_pin` one cashier's attempts at *somebody else's* manager PIN. Same
                thresholds as `pos_login`, counted apart, because this is the
                gate on voids, refunds and discounts — the ways money leaves.

Nothing here raises by itself. Callers ask `check` before verifying and call
`record_failure` or `clear` after, so the HTTP layer owns the status code and
the Indonesian wording.
"""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import uuid
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.models import PinAttempt, RequestLog

SCOPES = ("pos_login", "pos_device", "manager_pin", "owner_login")

# A gap longer than this and the count starts again: yesterday's fumbling must
# not add to today's.
WINDOW = timedelta(minutes=15)
# For one person's own PIN the count lasts longer. With fifteen minutes a patient
# guesser rested a quarter of an hour, started from zero and got through every
# 4-digit PIN in about a week. A right PIN still wipes the count at once.
WINDOWS = {
    "pos_login": timedelta(hours=2),
    "manager_pin": timedelta(hours=2),
    "pos_device": WINDOW,
    "owner_login": timedelta(hours=24),
}

# (failures at or above, cooldown). Ordered hardest first; the first match wins.
LADDER: dict[str, tuple[tuple[int, timedelta], ...]] = {
    "pos_login": ((20, timedelta(minutes=15)), (10, timedelta(minutes=2)), (5, timedelta(seconds=30))),
    "manager_pin": ((20, timedelta(minutes=15)), (10, timedelta(minutes=2)), (5, timedelta(seconds=30))),
    # Four times the per-person numbers: one shared tablet carries every
    # cashier's mistakes, and a rush must not trip it.
    "pos_device": ((80, timedelta(minutes=15)), (40, timedelta(minutes=2)), (20, timedelta(seconds=30))),
    # The dashboard PIN is reachable from the open internet, unlike the till,
    # which needs the pairing link. So the ladder starts earlier, and the count
    # lasts a day (WINDOWS): about 100 guesses a day from one place. The longest
    # wait stays 15 minutes, because the owner may be the one waiting. The owner's
    # own browser and every place on the internet are counted apart
    # (`phone_subject`), so a stranger who trips this does not keep the owner out.
    "owner_login": ((10, timedelta(minutes=15)), (5, timedelta(minutes=2)), (3, timedelta(seconds=30))),
}

# Counting per place alone, a guesser with a hundred addresses gets a hundred times
# the guesses. So all places nobody of the café is signed in from share this many in
# 24 hours: on average 33 days to hit one 4-digit PIN, 67 for all of them.
STRANGERS_A_DAY = 150
# When those are used up, a place that has not guessed yet still gets its first tries,
# because it may be the owner with a new phone. Only a guesser with some forty addresses
# a day can use that up too.
WITH_NEW_PLACES_A_DAY = 270
# The last thirty are for places where a till is signed in, so that the café's Wi-Fi
# still lets the owner's new phone in. A till key can make any address such a place, so
# it lifts no limit: this is the end for everybody together, staff included. For a 4-digit
# PIN that is 17 days on average, 33 for all of them.
EVERYBODY_A_DAY = 300
FIRST_TRIES = 3
CROWDED = ("Nomor ini lagi banyak dicoba dari tempat lain. Masuk dari HP atau laptop yang biasa dipakai, "
           "atau lewat Wi-Fi kafe")


@dataclass(frozen=True)
class Cooldown:
    """In force now. `seconds` is what the message tells the cashier to wait."""

    scope: str
    subject: str
    until: datetime
    failures: int

    @property
    def seconds(self) -> int:
        return max(1, int((self.until - datetime.now(timezone.utc)).total_seconds() + 0.999))


def staff_subject(staff_id: uuid.UUID | str) -> str:
    return f"staff:{staff_id}"


def network_of(real_ip: str | None) -> str | None:
    """The place on the internet a request comes from, as a mark that cannot be read
    back. `real_ip` is X-Real-IP, which Railway's edge sets itself. None on this
    machine or behind a proxy that does not say: then everybody shares one count."""
    try:
        address = ipaddress.ip_address((real_ip or "").strip())
    except ValueError:
        return None
    if not address.is_global:
        return None
    if address.version == 6:   # one customer can own a whole /48
        address = ipaddress.ip_network((address, 48), strict=False).network_address
    return hashlib.sha256(f"{get_settings().jwt_secret}|{address}".encode()).hexdigest()[:12]


# Places where somebody of the café is signed in now or was lately: "owner" the
# dashboard, "pos" the till. shortcut: kept in this process; after a restart a place is
# known again at the first request of any till or dashboard there.
_home: dict[tuple[uuid.UUID, str, str], datetime] = {}


def remember_home(business_id: uuid.UUID, network: str | None, scope: str) -> None:
    if network is None:
        return
    key = (business_id, network, scope)
    _home.pop(key, None)
    if len(_home) >= 5000:
        _home.pop(next(iter(_home)))
    _home[key] = datetime.now(timezone.utc)


def _is_home(business_id: uuid.UUID, network: str, scope: str) -> bool:
    seen = _home.get((business_id, network, scope))
    return seen is not None and datetime.now(timezone.utc) - seen < timedelta(days=30)


async def crowded(session: AsyncSession, business_id: uuid.UUID, phone: str, network: str | None) -> bool:
    """Too many wrong PINs today. A place with the owner's dashboard and no till has
    only its own count: nobody of the staff is there."""
    if network is None:
        return False
    till = _is_home(business_id, network, "pos")
    if not till and _is_home(business_id, network, "owner"):
        return False
    here = RequestLog.classified_intent == f"owner_login:{phone_subject(phone, network=network)}"
    wrong, wrong_here = (await session.execute(
        select(func.count(), func.count().filter(here)).select_from(RequestLog).where(
            RequestLog.business_id == business_id,
            RequestLog.created_at > datetime.now(timezone.utc) - timedelta(hours=24),
            RequestLog.classified_intent.startswith(f"owner_login:phone:{phone}@", autoescape=True),
        )
    )).one()
    return wrong >= EVERYBODY_A_DAY if till else _used_up(wrong, wrong_here)


def _used_up(wrong: int, wrong_here: int) -> bool:
    return wrong >= (WITH_NEW_PLACES_A_DAY if wrong_here < FIRST_TRIES else STRANGERS_A_DAY)


def phone_subject(phone: str, device: str | None = None, network: str | None = None) -> str:
    """Owner dashboard login is counted against the phone that was typed, not a
    staff id: the id is only known after the lookup succeeds, and guessing at a
    number that has no business must be throttled too.

    `device` is a browser the owner has logged in with before. It gets a counter
    of its own: one shared count let anybody who knew the number lock the owner
    out of the dashboard for as long as they kept typing. `network` does the same
    for a new phone of the owner's (`network_of`)."""
    return f"phone:{phone}|{device}" if device else f"phone:{phone}" + (f"@{network}" if network else "")


def device_subject(generation: int) -> str:
    """Keyed by the pairing generation, not the token: re-pairing (M15-T8)
    retires the links *and* forgives whatever the old device had accumulated,
    which is the same "everything before now is void" the owner just asked for."""
    return f"device:gen{int(generation)}"


def _cooldown_for(scope: str, failures: int) -> timedelta | None:
    for threshold, penalty in LADDER[scope]:
        if failures >= threshold:
            return penalty
    return None


async def _row(session: AsyncSession, business_id: uuid.UUID, scope: str, subject: str) -> PinAttempt | None:
    return (
        await session.execute(
            select(PinAttempt).where(
                PinAttempt.business_id == business_id,
                PinAttempt.scope == scope,
                PinAttempt.subject == subject,
            )
        )
    ).scalar_one_or_none()


# Tries of a twentieth of a second. A refund keeps its turn until it is written, so the
# same cashier's second one waits for that instead of being sent away.
PATIENCE = {"manager_pin": 60}


async def _alone(session: AsyncSession, business_id: uuid.UUID, scope: str, subject: str) -> bool:
    """One guess at a time per person, until the caller's transaction ends.
    Without it forty requests sent together all read "no cooldown yet" and all
    forty PINs were checked. Asks instead of queueing, because everybody in the
    queue would be holding a database connection."""
    key = func.hashtextextended(f"pin:{business_id}:{scope}:{subject}", 0)
    for attempt in range(PATIENCE.get(scope, 6)):
        if attempt:
            await asyncio.sleep(0.05)
        if (await session.execute(select(func.pg_try_advisory_xact_lock(key)))).scalar_one():
            return True
    return False


async def check(
    session: AsyncSession, business_id: uuid.UUID, scope: str, subject: str, *,
    path: str | None = None, now: datetime | None = None,
) -> Cooldown | None:
    """The cooldown in force for this subject, or None. Ask before verifying.

    A request that arrives *during* a cooldown is itself another attempt at the
    PIN — one we did not bother checking — so passing `path` counts and logs it.
    That is what makes the ladder escalate under a script: without it, hammering
    sits on the mildest penalty forever and the log shows five lines instead of
    the hundred that actually happened. Somebody who reads "wait 30 seconds" and
    waits is never counted. The owner's login does not pass it: there a tap too
    early must not make the wait longer, and a refused try is no guess.

    An answer with no `failures` means only that somebody else is having their turn."""
    assert scope in SCOPES, scope
    moment = now or datetime.now(timezone.utc)
    # Not for the shared tablet: two cashiers logging in together is a normal day.
    if scope != "pos_device" and not await _alone(session, business_id, scope, subject):
        return Cooldown(scope=scope, subject=subject, until=moment + timedelta(seconds=2), failures=0)
    row = await _row(session, business_id, scope, subject)
    if row is None or row.locked_until is None or row.locked_until <= moment:
        return None
    if path is not None:
        escalated = await record_failure(business_id, scope, subject, path=path, now=moment)
        if escalated is not None:
            return escalated
    return Cooldown(scope=scope, subject=subject, until=row.locked_until, failures=row.failures)


async def record_failure(
    business_id: uuid.UUID, scope: str, subject: str, *,
    path: str, now: datetime | None = None,
) -> Cooldown | None:
    """Count one wrong PIN and return the cooldown it earned, if any.

    **Takes no session, deliberately.** Every path that counts a failure then
    raises, and raising rolls the caller's transaction back — which would
    discard the count and leave the guard doing nothing at all. `verify_manager_pin`
    is called deep inside the order transaction, so there is no version of this
    that works on the caller's session. It opens its own (`side_session`: not
    from the pool the caller is already holding on to), commits, and is
    therefore unaffected by whatever the request does next.

    Always writes a `request_logs` row: a pattern of failures matters even when
    no single subject ever reached a threshold, and that is the record the owner
    or an auditor reads after the fact."""
    from app.core.db import side_session

    assert scope in SCOPES, scope
    moment = now or datetime.now(timezone.utc)
    async with side_session(business_id) as session:
        return await _record(session, business_id, scope, subject, path=path, moment=moment)


async def _record(
    session: AsyncSession, business_id: uuid.UUID, scope: str, subject: str, *,
    path: str, moment: datetime,
) -> Cooldown | None:
    # The row exists before it is counted on, and is locked while it is: two
    # misses at the same moment are two, not one and an error.
    await session.execute(
        insert(PinAttempt).values(business_id=business_id, scope=scope, subject=subject, failures=0,
                                  first_failed_at=moment, last_failed_at=moment)
        .on_conflict_do_nothing(index_elements=["business_id", "scope", "subject"])
    )
    row = (
        await session.execute(
            select(PinAttempt).where(PinAttempt.business_id == business_id, PinAttempt.scope == scope,
                                     PinAttempt.subject == subject).with_for_update()
        )
    ).scalar_one()
    if moment - row.last_failed_at > WINDOWS[scope]:
        # Outside the window: this is a fresh run of bad luck, not the old one.
        row.failures = 0
        row.first_failed_at = moment
        row.locked_until = None

    row.failures += 1
    row.last_failed_at = moment
    penalty = _cooldown_for(scope, row.failures)
    if penalty is not None:
        row.locked_until = moment + penalty

    session.add(RequestLog(
        business_id=business_id, channel="pos" if scope != "manager_pin" else "override",
        path=path, classified_intent=f"{scope}:{subject}", latency_ms=0,
        status="pin_locked" if penalty is not None else "pin_failed", created_at=moment,
    ))
    await session.flush()
    return (
        Cooldown(scope=scope, subject=subject, until=row.locked_until, failures=row.failures)
        if penalty is not None and row.locked_until is not None
        else None
    )


# Numbers without a café have no tenant to keep a count under, but they must be
# told to wait exactly like the others: "try again" for one number and "wait 30
# seconds" for the next is a list of who is registered.
# shortcut: kept in this process, gone after a restart. Nothing is guarded by
# it, it only has to look the same.
_strangers: dict[str, tuple[int, datetime, datetime | None]] = {}
_stranger_guesses: dict[str, deque[tuple[datetime, str]]] = {}


def stranger_crowded(phone: str, network: str | None) -> bool:
    since = datetime.now(timezone.utc) - timedelta(hours=24)
    places = [place for at, place in _stranger_guesses.get(phone, ()) if at > since]
    return network is not None and _used_up(len(places), places.count(network))


def count_stranger(phone: str, network: str | None = None, *, now: datetime | None = None) -> Cooldown | None:
    moment = now or datetime.now(timezone.utc)
    who = phone_subject(phone, network=network)
    failures, last, until = _strangers.pop(who, (0, moment, None))
    if until is not None and until > moment:
        _strangers[who] = (failures, last, until)
        return Cooldown("owner_login", who, until, failures)
    if moment - last > WINDOWS["owner_login"]:
        failures, until = 0, None
    failures += 1
    penalty = _cooldown_for("owner_login", failures)
    if penalty is not None:
        until = moment + penalty
    if len(_strangers) >= 5000:
        _strangers.pop(next(iter(_strangers)))
    _strangers[who] = (failures, moment, until)
    if network is not None:
        if phone not in _stranger_guesses and len(_stranger_guesses) >= 5000:
            _stranger_guesses.pop(next(iter(_stranger_guesses)))
        _stranger_guesses.setdefault(phone, deque(maxlen=WITH_NEW_PLACES_A_DAY)).append((moment, network))
    return Cooldown("owner_login", who, until, failures) if penalty is not None else None


async def clear(session: AsyncSession, business_id: uuid.UUID, scope: str, subject: str) -> None:
    """A correct PIN forgives everything that came before it. Nobody who knows
    the PIN should be paying for somebody else's guessing."""
    row = await _row(session, business_id, scope, subject)
    if row is not None:
        await session.delete(row)
        await session.flush()


async def active(session: AsyncSession, *, now: datetime | None = None) -> list[PinAttempt]:
    """Everything currently being counted, newest first — what the owner sees.
    Rows whose window has expired are not listed: they are history, and the
    history the owner wants is in `request_logs`."""
    moment = now or datetime.now(timezone.utc)
    rows = (
        await session.execute(
            select(PinAttempt)
            .where(or_(PinAttempt.last_failed_at > moment - WINDOW, PinAttempt.locked_until > moment))
            .order_by(PinAttempt.last_failed_at.desc())
        )
    ).scalars().all()
    return list(rows)
