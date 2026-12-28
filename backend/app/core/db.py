"""Async database engine/session plus the RLS tenant-context helper.

Every request that touches business data runs inside a transaction that first
executes `SET LOCAL app.current_business_id = '<uuid>'` — the value comes from
the verified JWT, never from a client-supplied header. Row-Level Security
policies on every business-scoped table key off that setting, so even a buggy
query cannot cross tenants.

Background jobs (cron) connect with the same credentials but iterate businesses
explicitly and set the tenant context per business — never a cross-tenant query
by accident.
"""
import ssl
import time
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy import ARRAY, Select, event, func, insert, literal, literal_column, select, text
from sqlalchemy.exc import InvalidatePoolError
from sqlalchemy.pool import NullPool

from app.core.config import LOCAL_HOSTS, get_settings

BACKEND_DIR = Path(__file__).resolve().parents[2]
# Supabase's pooler presents a certificate chained to Supabase's own root CA,
# which is not in any system trust store — verifying against the default store
# fails with CERTIFICATE_VERIFY_FAILED. The CA is public (downloaded from the
# project's Database settings) and committed here so verification stays ON.
BUNDLED_SUPABASE_CA = BACKEND_DIR / "certs" / "supabase-ca.crt"


def ssl_context_for(database_url: str, root_cert: str | None = None) -> ssl.SSLContext | None:
    """TLS for a remote database, always verified. None for a local one.

    `root_cert` (DATABASE_SSL_ROOT_CERT) names the CA to trust, relative paths
    resolving against backend/. Without it, a Supabase host uses the bundled
    Supabase CA and anything else uses the system store. Verification is never
    turned off: a missing CA file is an error, not a downgrade."""
    host = urlsplit(database_url).hostname or ""
    if host in LOCAL_HOSTS:
        return None
    if root_cert:
        cafile = Path(root_cert)
        if not cafile.is_absolute():
            cafile = BACKEND_DIR / cafile
    elif host.endswith((".supabase.com", ".supabase.co")):
        cafile = BUNDLED_SUPABASE_CA
    else:
        return ssl.create_default_context()
    if not cafile.is_file():
        raise FileNotFoundError(f"database CA certificate not found: {cafile}")
    context = ssl.create_default_context(cafile=str(cafile))
    # Python 3.13 turns on VERIFY_X509_STRICT, which rejects Supabase Root 2021
    # CA for lacking a keyUsage extension. Only that strictness is relaxed, and
    # only for the pinned CA: chain, expiry and hostname are still verified.
    context.verify_flags &= ~ssl.VERIFY_X509_STRICT
    return context


settings = get_settings()

# command_timeout: a database that stops answering in the middle must not hold
# the till for minutes; the page gets a plain answer and asks again.
_connect_args: dict = {"statement_cache_size": 0, "timeout": 5, "command_timeout": 30}
_ssl = ssl_context_for(settings.database_url, settings.database_ssl_root_cert)
if _ssl is not None:
    _connect_args["ssl"] = _ssl

# statement_cache_size=0 keeps asyncpg compatible with Supabase's PgBouncer
# transaction-mode pooler (prepared statements don't survive pooled connections).
# Ten at most, as before (Supabase allows about fifteen, and during a deploy two
# servers run side by side). An evening needs six or seven at once: opening one is
# many trips, so those stay. The one used last goes first, it is known to be alive.
engine = create_async_engine(
    settings.database_url,
    pool_size=7,
    max_overflow=3,
    pool_use_lifo=True,
    pool_timeout=10,
    connect_args=_connect_args,
)

USED_JUST_NOW = 5   # seconds


@event.listens_for(engine.sync_engine, "checkin")
def _put_back(connection, record) -> None:
    record.info["put_back"] = time.monotonic()


@event.listens_for(engine.sync_engine, "checkout")
def _still_there(connection, record, _proxy) -> None:
    """Does this connection still reach the database? One round trip, and none
    when it was used just now. `pool_pre_ping` walks there and back four times
    before every request (begin, prepare, run, rollback), and with the database
    some milliseconds away that was a good part of every small answer."""
    if connection.driver_connection.is_closed():
        raise InvalidatePoolError()
    put_back = record.info.get("put_back")     # None: opened this moment
    if put_back is None or time.monotonic() - put_back < USED_JUST_NOW:
        return
    try:
        connection.run_async(lambda line: line.execute("select 1", timeout=5))
    except Exception as exc:
        raise InvalidatePoolError() from exc   # the pool opens a new one


SessionLocal = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


# `Order.status == OPEN`, not `== "open"`: the index of what is open only holds rows
# with that status, and a status sent along as a value may be any. After five times the
# database settles on one plan for all values, and it read every order there ever was
# for the till and the kitchen screen, every few seconds.
OPEN = literal_column("'open'")

# The tenant rule asks for the setting again on every row it looks at. The database
# takes that for free and reads whole tables, which after a year of orders is the
# slowest way there is; through an index it asks once. The two costs tell it what a
# row really takes. Extra workers and compiling a question first are for questions of
# minutes: here they took longer than the answer, for the kitchen board three times as
# long. All in the same question, so it costs no trip, and gone with the transaction.
_PIN = text("""select set_config('app.current_business_id', :bid, true),
    set_config('random_page_cost', '1.1', true), set_config('cpu_operator_cost', '0.01', true),
    set_config('max_parallel_workers_per_gather', '0', true), set_config('jit', 'off', true)""")


async def set_tenant(session: AsyncSession, business_id: uuid.UUID | str) -> None:
    """Pin the RLS tenant for the current transaction.

    SET LOCAL only lasts until the transaction ends, so this must be called at
    the start of each transaction (SessionLocal begins one implicitly on first
    statement).
    """
    # set_config with is_local=true == SET LOCAL, but parameterizable.
    await session.execute(_PIN, {"bid": str(business_id)})


@asynccontextmanager
async def tenant_session(business_id: uuid.UUID | str) -> AsyncIterator[AsyncSession]:
    """Session pre-scoped to one business. Commits on clean exit."""
    async with SessionLocal() as session:
        await set_tenant(session, business_id)
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


# For the one write that happens while the caller still holds a connection of its
# own (a wrong PIN, app/services/pin_guard.py). Taken from the same pool, ten
# wrong PINs at once each held one connection and waited for a second, and the
# server stood still for thirty seconds. No pool: nothing here to wait for.
_side_engine = create_async_engine(settings.database_url, poolclass=NullPool, connect_args=_connect_args)
_SideSession = async_sessionmaker(_side_engine, class_=AsyncSession, expire_on_commit=False)


@asynccontextmanager
async def side_session(business_id: uuid.UUID | str) -> AsyncIterator[AsyncSession]:
    """`tenant_session` for code that runs inside somebody else's transaction."""
    async with _SideSession() as session:
        await set_tenant(session, business_id)
        yield session
        await session.commit()


async def release(session: AsyncSession, business_id: uuid.UUID | str) -> None:
    """Commit, and hand the connection back while something slow (an AI model, an
    upload) runs: a till must never wait for rows or connections held through that.
    The session stays usable; its next statement opens a transaction for the same tenant."""
    await session.commit()
    if not session.info.get("tenant_follows"):
        session.info["tenant_follows"] = True
        event.listen(
            session.sync_session, "after_begin",
            lambda _s, _t, conn: conn.execute(_PIN, {"bid": str(business_id)}),
        )


@asynccontextmanager
async def plain_session() -> AsyncIterator[AsyncSession]:
    """Session with no tenant context — for tenant-resolution lookups only
    (e.g. matching an inbound WhatsApp sender to businesses.owner_phone).
    `businesses` itself is not business_id-scoped."""
    async with SessionLocal() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


def as_rows(model, rows: list[dict]) -> Select:
    """These rows as a query, one array per column. Every row names the same columns.
    One statement for all of them: the session sends new objects one by one, which with
    the database some milliseconds away takes minutes for five hundred."""
    columns = model.__table__.c
    return select(*(func.unnest(literal([row[name] for row in rows], ARRAY(columns[name].type))).label(name) for name in rows[0]))


async def insert_rows(session: AsyncSession, model, rows: list[dict]) -> None:
    await session.execute(insert(model.__table__).from_select(list(rows[0]), as_rows(model, rows)))
