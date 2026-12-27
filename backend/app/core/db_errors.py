import asyncio

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from sqlalchemy.exc import DBAPIError, OperationalError

from app.core.config import get_settings, runs_on_this_machine

DB_UNAVAILABLE = (
    "Database tidak dapat dihubungi. Pastikan Postgres lokal berjalan "
    "(`python scripts/local-pg.py status` atau `docker compose ps`) dan DATABASE_URL di "
    "backend/.env benar. Kalau memakai Supabase: pastikan proyeknya aktif dan jaringanmu "
    "mengizinkan koneksi ke port 5432 (coba hotspot ponsel kalau Wi‑Fi kampus memblokir)."
)


def db_unavailable() -> str:
    """The long version is for whoever is running this on their own machine. On
    live it told every visitor how the server is set up."""
    if runs_on_this_machine(get_settings()):
        return DB_UNAVAILABLE
    return "Database tidak dapat dihubungi — coba lagi sebentar lagi ya"


async def number_too_big(request: Request, exc: Exception) -> JSONResponse:
    return JSONResponse(status_code=422, content={"detail": "Angkanya terlalu besar, periksa lagi"})


async def database_refused(request: Request, exc: DBAPIError) -> JSONResponse:
    """The refusals a person can do something about; the rest stays a 500."""
    code = getattr(exc.orig, "sqlstate", None)
    if code == "22003":     # the number does not fit its column
        return await number_too_big(request, exc)
    if code in ("22021", "22P05"):     # an invisible zero sign, which text cannot hold
        return JSONResponse(status_code=422, content={"detail": "Ada tanda yang tidak bisa disimpan, ketik ulang tulisannya"})
    if code == "40P01":     # two transactions waited for each other; nothing of this one was kept
        return JSONResponse(status_code=409, content={"detail": "Lagi dipakai barengan, coba sekali lagi"})
    raise exc


def raise_if_db_unreachable(exc: BaseException) -> None:
    """Map pool/connect timeouts into a 503 the login form can surface."""
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError, OSError, OperationalError, DBAPIError)):
        raise HTTPException(status_code=503, detail=db_unavailable()) from exc
    raise exc
