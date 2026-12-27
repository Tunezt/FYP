"""scripts/cadangan.py, the owner's one backup command (siap-aman).

The whole run against a hosted-like Postgres 17 over TLS is done by hand with
siap-live/checks/aman/hosted_like.py; here is what decides whether the word
"BERHASIL" may be said.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import importlib.util
import struct
import sys
import uuid
from pathlib import Path

import pytest

from app.core.config import get_settings
from app.jobs import backup as backup_job
from app.jobs.backup import connection_env, run_backup, source_url

from tests.test_restore_drill import drill_module

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def cadangan(monkeypatch, tmp_path):
    monkeypatch.setenv("BACKUP_DIR", str(tmp_path))
    spec = importlib.util.spec_from_file_location("cadangan", ROOT / "scripts" / "cadangan.py")
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "cadangan", module)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def small_db():
    """A database of its own with one table, so a row can be changed in it."""
    name = f"wp_cadangan_{uuid.uuid4().hex[:8]}"
    asyncio.run(drill_module.create_scratch(source_url(), name))
    yield drill_module.with_database(source_url(), name)
    asyncio.run(drill_module.drop_scratch(source_url(), name))


def test_one_changed_value_is_seen_and_the_order_of_rows_is_not(small_db):
    """Counting rows would call all three of these the same."""
    async def prints_after(*statements):
        conn = await drill_module.connect(small_db)
        try:
            for statement in statements:
                await conn.execute(statement)
            return await drill_module.fingerprints(conn)
        finally:
            await conn.close()

    first = asyncio.run(prints_after(
        "create table bayar (id int, jumlah numeric(12,2), catatan text)",
        "insert into bayar values (1, 15000, 'a'), (2, 20000, null)"))
    swapped = asyncio.run(prints_after("truncate bayar", "insert into bayar values (2, 20000, null), (1, 15000, 'a')"))
    changed = asyncio.run(prints_after("update bayar set jumlah = 15000.01 where id = 1"))
    assert first["bayar"][0] == 2 and first == swapped
    assert changed["bayar"][0] == 2 and changed != first

    result = drill_module.Drill(dump=Path("x"), scratch="x", prints=changed)
    drill_module.compare_rows(result, first)
    assert result.ok is False and "bayar" in result.phases[-1].detail
    result = drill_module.Drill(dump=Path("x"), scratch="x", prints=swapped)
    drill_module.compare_rows(result, first)
    assert result.ok is True


def test_the_dump_is_of_the_moment_that_was_compared(monkeypatch, tmp_path, small_db):
    """A sale that arrives between the dump and the comparison must not make a
    good backup look bad, or hide in it."""
    settings = get_settings().model_copy(update={
        "backup_dir": str(tmp_path), "environment": "development", "backup_database_url": small_db})
    monkeypatch.setattr(backup_job, "get_settings", lambda: settings)
    monkeypatch.setattr(backup_job, "REQUIRED_TABLES", ("bayar",))
    monkeypatch.setattr(settings, "backup_min_bytes", 1)

    async def go():
        conn, other = await drill_module.connect(small_db), await drill_module.connect(small_db)
        try:
            await conn.execute("create table bayar (id int)")
            await conn.execute("insert into bayar values (1)")
            async with conn.transaction(isolation="repeatable_read", readonly=True):
                snapshot = await conn.fetchval("select pg_export_snapshot()")
                await other.execute("insert into bayar values (2)")
                result = await asyncio.to_thread(run_backup, None, snapshot)
                assert result.ok, result.error
                seen = (await drill_module.fingerprints(conn))["bayar"][0]
            await conn.execute("drop table bayar")
        finally:
            await conn.close()
            await other.close()
        restored = drill_module.restore(Path(result.path), small_db)
        assert restored.returncode == 0, restored.stderr
        return seen, (await drill_module.table_counts(small_db))["bayar"]

    assert asyncio.run(go()) == (1, 1)


def test_the_hosts_own_things_stay_out_of_the_dump(monkeypatch, tmp_path, small_db):
    """Supabase's schemas and roles exist nowhere else: with them in the dump, or
    their rights on our tables, a restore on any other server stops halfway."""
    role = f"tamu_{uuid.uuid4().hex[:8]}"
    settings = get_settings().model_copy(update={
        "backup_dir": str(tmp_path), "environment": "development", "backup_database_url": small_db})
    monkeypatch.setattr(backup_job, "get_settings", lambda: settings)
    monkeypatch.setattr(backup_job, "REQUIRED_TABLES", ("bayar",))
    monkeypatch.setattr(settings, "backup_min_bytes", 1)

    async def run(*statements):
        conn = await drill_module.connect(small_db)
        try:
            for statement in statements:
                await conn.execute(statement)
            return await conn.fetchval("select to_regclass('auth.users') is null and to_regclass('public.bayar') is not null")
        finally:
            await conn.close()

    asyncio.run(run(f"create role {role}", "create schema auth", "create table auth.users (id int)",
                    "create table bayar (id int)", f"grant all on bayar to {role}"))
    try:
        result = run_backup()
        assert result.ok, result.error
    finally:
        asyncio.run(run("drop table bayar", "drop schema auth cascade", f"drop role {role}"))
    restored = drill_module.restore(Path(result.path), small_db)
    assert restored.returncode == 0, restored.stderr
    assert asyncio.run(run()) is True


def test_a_true_copy_of_odd_data_is_a_good_backup_and_says_so(cadangan):
    result = drill_module.Drill(dump=Path("x"), scratch="x")
    result.record("every row", 0, True)
    result.record("invariants", 0, False, "FAILED tests/test_invariants.py::test_books - x\n1 failed")
    broken, notes = cadangan.verdict_on(result)
    assert broken == [] and "test_books" in notes[0]
    result.record("every row", 0, False, "not the same as the source: orders")
    broken, _ = cadangan.verdict_on(result)
    assert broken == ["every row: not the same as the source: orders"]


def test_the_address_is_made_fit_for_a_dump(cadangan):
    fit = cadangan.session_address("postgresql://postgres.abc:p%40ss@aws-1.pooler.supabase.com:6543/postgres?pgbouncer=true")
    assert fit == "postgresql+asyncpg://postgres.abc:p%40ss@aws-1.pooler.supabase.com:5432/postgres"
    with pytest.raises(cadangan.Gagal):
        cadangan.session_address("https://supabase.com/dashboard")


def test_the_server_is_checked_against_supabases_own_certificate():
    env = connection_env("postgresql+asyncpg://u:p@aws-1.pooler.supabase.com:5432/postgres")
    assert Path(env["PGSSLROOTCERT"]).is_file()


def test_the_login_list_loses_only_what_the_tools_cannot_do(cadangan):
    def said(*ways):
        body = struct.pack("!i", 10) + b"".join(w + b"\0" for w in ways) + b"\0"
        return b"R" + struct.pack("!i", len(body) + 4) + body

    assert cadangan.without_channel_binding(said(b"SCRAM-SHA-256-PLUS", b"SCRAM-SHA-256")) == said(b"SCRAM-SHA-256")
    md5 = b"R" + struct.pack("!ii", 12, 5) + b"salt"
    assert cadangan.without_channel_binding(md5) == md5


def test_a_failed_daily_run_shows_a_message(cadangan, monkeypatch, tmp_path):
    shown = []
    monkeypatch.setattr(cadangan, "fetch_tools", lambda: (_ for _ in ()).throw(cadangan.Gagal("internet mati")))
    monkeypatch.setattr(cadangan, "show_message", shown.append)
    monkeypatch.setattr(sys, "argv", ["cadangan.py", "--diam"])
    assert cadangan.main() == 1
    assert "internet mati" in shown[0]
    assert "GAGAL" in (tmp_path / "HASIL TERAKHIR.txt").read_text(encoding="utf-8")
