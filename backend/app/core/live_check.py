"""What the live server must not start with, and must not write down (siap-aman).

A wrong setting on live does not look wrong: with the example JWT_SECRET anyone
can sign themselves an owner session for any café, and with a DATABASE_URL role
that skips row security every café can read every other one, while all screens
work as usual. So the server says no at the start, by the name of the setting and
never its value. Railway then keeps the version that was already running.
"""
import logging
import re

from app.core.config import Settings, is_placeholder, runs_on_this_machine

logger = logging.getLogger("live_check")

KNOWN_SECRETS = {"dev-secret-do-not-use-in-production", "CHANGE_ME_LONG_RANDOM_STRING"}


def meant_as_live(settings: Settings) -> bool:
    """Railway takes a value as it is typed: "Production" is not "production"."""
    return settings.environment.strip().lower() == "production"


def unsafe(settings: Settings) -> list[str]:
    """Settings that open the live server to strangers. Empty on a developer's
    machine, whatever is set there."""
    if runs_on_this_machine(settings):
        return []
    found = []
    if settings.environment != "production" and meant_as_live(settings):
        found.append("ENVIRONMENT has a capital letter or a space in it; write exactly: production")
    elif settings.environment != "production":
        found.append("ENVIRONMENT is not 'production' although the database is on another machine")
    secret = settings.jwt_secret
    # Not stricter than it must be: a new secret ends the printer keys, the till links
    # and the QR stickers in a café nobody can visit.
    if is_placeholder(secret) or secret in KNOWN_SECRETS or len(secret) < 16:
        found.append("JWT_SECRET is an example value or shorter than 16 characters")
    # The browser compares it sign by sign: one '/' too many and the website cannot
    # reach the server, while the server itself looks healthy.
    origin = settings.frontend_origin
    example = "like https://name.vercel.app"
    if "*" in origin:
        found.append("FRONTEND_ORIGIN allows every website")
    elif not origin.strip():
        found.append(f"FRONTEND_ORIGIN is empty; fill in the address of the website, {example}")
    elif re.fullmatch(r"https?://[^/\s,]+/+", origin):
        found.append(f"FRONTEND_ORIGIN has a '/' at the end; take it off, {example}")
    elif not re.fullmatch(r"https?://[^/\s,]+", origin):
        found.append(f"FRONTEND_ORIGIN is not one plain website address; write it {example}")
    return found


def refuse_unsafe_live(settings: Settings) -> None:
    found = unsafe(settings)
    if found and meant_as_live(settings):
        raise RuntimeError("Refusing to start: " + "; ".join(found))
    for problem in found:   # a laptop working against a remote database: allowed, but said out loud
        logger.error("UNSAFE SETTING: %s", problem)


async def refuse_role_without_row_security(settings: Settings) -> None:
    """Row security is what keeps the cafés apart, and Supabase's own `postgres`
    role skips it. Only a clear yes stops the server: a database that is still
    waking up is not a reason to stay down."""
    from sqlalchemy import text

    from app.core.db import plain_session

    if settings.environment != "production":
        return
    try:
        async with plain_session() as session:
            skips = (await session.execute(
                text("select rolsuper or rolbypassrls from pg_roles where rolname = current_user")
            )).scalar_one_or_none()
    except Exception as exc:
        logger.warning("could not check the database role at start: %s", type(exc).__name__)
        return
    if skips:
        raise RuntimeError("Refusing to start: DATABASE_URL uses a role that skips row security; use the restricted app_role")


_KEYS = re.compile(r"eyJ[\w-]+(?:\.[\w-]+){0,2}|(?<=[?&]key=)[^&\s\"]+")


class KeepKeysOut(logging.Filter):
    """The till's link, the menu's link and a guest's key are part of the
    address, so uvicorn wrote them in the log line by line, and the till's link
    never expires."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(_KEYS.sub("...", a) if isinstance(a, str) else a for a in record.args)
        return True
