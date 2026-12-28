"""What keeps the café from waiting (siap-cepat): the server asks the database one
question after the other, and each one takes the whole way there and back."""
import asyncio

import asyncpg
import httpx
import pytest
from sqlalchemy import text

from app.core import db
from app.core.db import plain_session


async def _line() -> int:
    async with plain_session() as s:
        return (await s.execute(text("select pg_backend_pid()"))).scalar_one()


@pytest.mark.parametrize("idle", [False, True])
async def test_a_connection_that_was_cut_is_not_given_to_anybody(monkeypatch, idle):
    """The database restarted while the connection lay in the pool."""
    if idle:
        monkeypatch.setattr(db, "USED_JUST_NOW", 0)
    first = await _line()
    async with db._side_engine.connect() as other:
        assert (await other.execute(text("select pg_terminate_backend(:p)"), {"p": first})).scalar_one()
    await asyncio.sleep(0.2)
    assert await _line() != first


async def test_a_connection_that_stopped_answering_is_replaced(monkeypatch):
    """The network dropped it without a word: only asking shows that."""
    monkeypatch.setattr(db, "USED_JUST_NOW", 0)
    first = await _line()
    real, asked = asyncpg.connection.Connection.execute, []

    async def silent_once(self, query, *args, **kwargs):
        if query == "select 1" and not asked:
            asked.append(query)
            raise TimeoutError
        return await real(self, query, *args, **kwargs)

    monkeypatch.setattr(asyncpg.connection.Connection, "execute", silent_once)
    assert await _line() != first
    assert asked


async def test_a_connection_used_just_now_is_not_asked_first(monkeypatch):
    first = await _line()
    real, asked = asyncpg.connection.Connection.execute, []

    async def listen(self, query, *args, **kwargs):
        asked.append(query)
        return await real(self, query, *args, **kwargs)

    monkeypatch.setattr(asyncpg.connection.Connection, "execute", listen)
    assert await _line() == first
    assert "select 1" not in asked


async def test_the_health_page_says_how_far_the_database_is():
    from app.main import app

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        said = (await client.get("/health/db")).json()
    assert said["database"] == "connected" and 0 < said["round_trip_ms"] < 1000
