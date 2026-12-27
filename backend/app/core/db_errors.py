"""What a person reads when the server itself is in trouble."""
import asyncio
import logging
from decimal import InvalidOperation

from fastapi import HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy.exc import DBAPIError, InterfaceError, OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeout

logger = logging.getLogger("app")

DB_UNAVAILABLE = "Data kafe sedang tidak bisa dibuka. Tunggu sebentar, lalu coba lagi."
SERVER_BROKE = "Ada gangguan di server. Tunggu sebentar, lalu coba lagi."
TOO_BIG = "Angkanya terlalu besar untuk disimpan. Periksa lagi, lalu simpan."
CANNOT_KEEP = "Ada isian yang tidak bisa disimpan. Periksa angka dan tulisannya, lalu simpan lagi."
# For whoever runs the server, in its log only.
DB_HINT = (
    "database unreachable: is Postgres running (python scripts/local-pg.py status) and is DATABASE_URL in "
    "backend/.env right? With Supabase: is the project active and does this network allow port 5432?"
)


def _db_gone(exc: BaseException) -> bool:
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError, OSError, OperationalError, InterfaceError, PoolTimeout)):
        return True
    return isinstance(exc, DBAPIError) and bool(exc.connection_invalidated)


def _not_storable(exc: BaseException | None) -> str | None:
    """The database refused what was typed: a price with too many zeros, a
    fraction that rounds to nothing, a character no text can hold. Trying again
    would never help, so this must not read as trouble with the server."""
    while exc is not None:
        code = getattr(exc, "sqlstate", None) or ""
        if code == "22003" or isinstance(exc, (OverflowError, InvalidOperation)):
            return TOO_BIG
        if isinstance(exc, UnicodeEncodeError) or code in ("22021", "23514"):
            return CANNOT_KEEP
        exc = exc.__cause__ or exc.__context__
    return None


def raise_if_db_unreachable(exc: BaseException) -> None:
    """Map pool/connect timeouts into a 503 the login form can surface."""
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError, OSError, OperationalError, DBAPIError, PoolTimeout)):
        logger.error(DB_HINT, exc_info=exc)
        raise HTTPException(status_code=503, detail=DB_UNAVAILABLE) from exc
    raise exc


class PlainFailures:
    """Innermost, so a crash is still answered through CORS: outside it the
    browser hides the answer and the page can only say "Failed to fetch"."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        started = False

        async def sending(message):
            nonlocal started
            started = started or message["type"] == "http.response.start"
            await send(message)

        try:
            await self.app(scope, receive, sending)
        except Exception as exc:
            if started:
                raise
            refused = _not_storable(exc)
            if refused:
                logger.warning("%s %s: not storable: %s", scope["method"], scope["path"], str(exc)[:300])
                return await JSONResponse({"detail": refused}, status_code=422)(scope, receive, send)
            gone = _db_gone(exc)
            logger.error("%s %s: %s", scope["method"], scope["path"], DB_HINT if gone else "crashed", exc_info=exc)
            answer = JSONResponse({"detail": DB_UNAVAILABLE if gone else SERVER_BROKE}, status_code=503 if gone else 500)
            await answer(scope, receive, send)
