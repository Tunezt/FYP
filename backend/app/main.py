import asyncio
import logging
import sys
import time
from contextlib import asynccontextmanager

if sys.platform == "win32":
    # asyncpg + SSL on Windows defaults to ProactorEventLoop, which hangs or
    # resets Supabase pooler connections — SelectorEventLoop is required.
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from starlette.background import BackgroundTask

from app.core.config import get_settings, runs_on_this_machine

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("app")

settings = get_settings()

from app.core import otp_fallback  # noqa: E402

otp_fallback.announce(settings)

from app.core.body_limit import BodyLimit  # noqa: E402
from app.core.live_check import KeepKeysOut, refuse_role_without_row_security, refuse_unsafe_live  # noqa: E402
from app.core.once import forget_old_forever  # noqa: E402

refuse_unsafe_live(settings)
logging.getLogger("uvicorn.access").addFilter(KeepKeysOut())


@asynccontextmanager
async def lifespan(_app: FastAPI):
    from app.whatsapp import watch

    await refuse_role_without_row_security(settings)
    beside = [asyncio.create_task(forget_old_forever()), watch.start()]
    yield
    for task in beside:
        if task is not None:
            task.cancel()


# The list of every route with its fields is for whoever builds this, not for visitors.
_docs = {} if runs_on_this_machine(settings) else {"docs_url": None, "redoc_url": None, "openapi_url": None}
app = FastAPI(title="Warung Pintar API", version="0.1.0", lifespan=lifespan, **_docs)

from app.core.db_errors import PlainFailures  # noqa: E402
from app.core.unchanged import Unchanged  # noqa: E402

app.add_middleware(Unchanged)   # added first = innermost: it compares the answer before it is packed
app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=5)   # a menu or a list of bills becomes a tenth on the wifi
app.add_middleware(PlainFailures)   # inside CORS
app.add_middleware(BodyLimit)   # inside CORS too, so the page can read the refusal
app.add_middleware(
    CORSMiddleware,
    allow_origins=(
        [
            settings.frontend_origin,
            "http://localhost:3001",
            "http://127.0.0.1:3000",
            "http://127.0.0.1:3001",
        ]
        if settings.environment == "development"
        else [settings.frontend_origin]
    ),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    # bill-1: a 409 for a busy table names the open bill so the till can open it
    # core/once.py: says that a repeated save is recognised here, and when it was stored
    # core/unchanged.py: ETag
    expose_headers=["X-Open-Bill-Id", "X-Once", "X-Once-At", "X-Once-Adds", "ETag"],
    max_age=7200,   # a browser asks "may I?" once per address, a trip of its own, and keeps the answer this long
)


from decimal import InvalidOperation  # noqa: E402

from fastapi.exceptions import RequestValidationError  # noqa: E402
from sqlalchemy.exc import DBAPIError  # noqa: E402

from app.core.db_errors import database_refused, number_too_big  # noqa: E402
from app.core.validation import validation_handler  # noqa: E402

# till-2: a schema refusal names the fields in Indonesian instead of handing the
# screen a list of English pydantic errors.
app.add_exception_handler(RequestValidationError, validation_handler)
app.add_exception_handler(InvalidOperation, number_too_big)
app.add_exception_handler(DBAPIError, database_refused)

from app.core.stale import ChangedElsewhere, changed_elsewhere_handler  # noqa: E402

app.add_exception_handler(ChangedElsewhere, changed_elsewhere_handler)


@app.middleware("http")
async def latency_header(request: Request, call_next):
    """Wall-clock latency header on every response, plus a persistent
    request_logs row for authenticated dashboard API calls (WhatsApp messages
    and POS sales write their own richer rows in their handlers)."""
    start = time.perf_counter()
    response = await call_next(request)
    latency_ms = int((time.perf_counter() - start) * 1000)
    response.headers["X-Response-Time-Ms"] = str(latency_ms)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers.setdefault("Cache-Control", "no-store")   # takings and names do not stay in a shared browser
    response.headers.setdefault("X-Once", "1")

    business_id = getattr(request.state, "business_id", None)
    path = request.url.path
    if business_id is not None and path.startswith("/api") and path != "/api/stock-template" and response.status_code != 503:
        # After the answer has left: nobody waits for a line in the log.
        response.background = BackgroundTask(_log_dashboard_call, business_id, path, latency_ms, response.status_code)
    return response


async def _log_dashboard_call(business_id, path: str, latency_ms: int, status_code: int) -> None:
    from app.core.db import tenant_session
    from app.models import RequestLog

    try:
        async with tenant_session(business_id) as session:
            session.add(RequestLog(
                business_id=business_id, channel="dashboard", path=path, latency_ms=latency_ms,
                status="ok" if status_code < 400 else str(status_code),
            ))
    except Exception:
        logger.exception("request_logs write failed (non-fatal)")


@app.get("/health")
async def health():
    return {"status": "ok", "environment": settings.environment}


@app.get("/health/db")
async def health_db():
    """Is the database there, and how far away? `round_trip_ms` is one question
    there and back, the middle one of five that ask for nothing. A sale asks
    some thirty in a row, so this number times thirty is what the till waits.
    docs/runbook.md says which number is good."""
    from sqlalchemy import text

    from app.core.db import plain_session
    from app.core.db_errors import db_unavailable

    try:
        async with plain_session() as session:
            await session.execute(text("select 1"))
            trips = []
            for _ in range(5):
                start = time.perf_counter()
                await session.execute(text("select 1"))
                trips.append((time.perf_counter() - start) * 1000)
        return {"status": "ok", "database": "connected", "round_trip_ms": round(sorted(trips)[2], 1)}
    except Exception as exc:
        logger.warning("database health check failed: %s", exc)
        return {"status": "error", "database": "unreachable", "detail": db_unavailable()}


def _include_routers() -> None:
    """Routers are registered here as each build phase lands them."""
    from app.api.auth import router as auth_router
    from app.api.pos import router as pos_router
    from app.api.dashboard import router as dashboard_router
    from app.api.menu import router as menu_router
    from app.api.printing import agent_router, owner_router as printer_owner_router, pos_router as print_pos_router
    from app.api.printing import printers_pos_router
    from app.whatsapp.webhook import router as webhook_router
    from app.api.public import router as public_router
    from app.api.whatsapp import router as whatsapp_router

    app.include_router(auth_router)
    app.include_router(pos_router)
    app.include_router(dashboard_router)
    app.include_router(menu_router)
    app.include_router(agent_router)
    app.include_router(print_pos_router)
    app.include_router(printer_owner_router)
    app.include_router(printers_pos_router)
    app.include_router(webhook_router)
    app.include_router(whatsapp_router)
    app.include_router(public_router)   # till-5b: the scanned web receipt


def _load_everything() -> None:
    """Loads now what a message or a page would load later, so a file that cannot be
    loaded stops the start (the old version keeps running), not the café's evening."""
    import importlib
    import pkgutil

    for name in ("app.ai", "app.jobs.rules", "app.metrics", "app.services", "app.whatsapp"):
        package = importlib.import_module(name)
        for module in pkgutil.walk_packages(getattr(package, "__path__", []), f"{name}."):
            importlib.import_module(module.name)


_include_routers()
_load_everything()
