import asyncio

from fastapi import HTTPException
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


def raise_if_db_unreachable(exc: BaseException) -> None:
    """Map pool/connect timeouts into a 503 the login form can surface."""
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError, OSError, OperationalError, DBAPIError)):
        raise HTTPException(status_code=503, detail=db_unavailable()) from exc
    raise exc
