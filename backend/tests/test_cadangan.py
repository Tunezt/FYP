"""scripts/cadangan.py, the owner's one backup command (siap-aman).

The whole run against a hosted-like Postgres 17 over TLS is done by hand with
siap-live/checks/aman/hosted_like.py; here is what decides whether the word
"BERHASIL" may be said.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import hashlib
import importlib.util
import os
import shutil
import struct
import subprocess
import sys
import time
import uuid
import zipfile
from contextlib import nullcontext
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import asyncpg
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


# ── a run always ends with a clear word (siap-aman, after the review) ────────


@pytest.fixture
def run(cadangan, monkeypatch):
    """main() with its two outside parts replaced: fetching the tools and the backup."""
    for name in ("PG_BIN_DIR", "ENVIRONMENT"):
        monkeypatch.setenv(name, os.environ.get(name, ""))   # main() sets them; put back afterwards
    monkeypatch.chdir(ROOT / "backend")
    shown = []
    monkeypatch.setattr(cadangan, "show_message", shown.append)
    monkeypatch.setattr(cadangan, "fetch_tools", lambda: None)
    monkeypatch.setattr(cadangan, "live_address", lambda may_ask: "postgresql+asyncpg://u:RAHASIA@h/db")

    def go(end, *argv):
        async def back_up_and_prove(url):
            if isinstance(end, BaseException):
                raise end
            return end(url) if callable(end) else end

        monkeypatch.setattr(cadangan, "back_up_and_prove", back_up_and_prove)
        monkeypatch.setattr(sys, "argv", ["cadangan.py", *argv])
        shown.clear()
        return cadangan.main(), list(shown)

    return go


def _file(tmp_path):
    return (tmp_path / "HASIL TERAKHIR.txt").read_text(encoding="utf-8")


@pytest.mark.parametrize("end", [
    KeyError("RAHASIA"), SystemExit("RAHASIA"), KeyboardInterrupt(), TimeoutError(), MemoryError(),
    asyncpg.InterfaceError("connection is closed"),
], ids=lambda e: type(e).__name__)
def test_every_error_is_said_and_keeps_the_password_out(run, tmp_path, capsys, end):
    code, shown = run(end, "--diam")
    assert code == 1
    assert "GAGAL. " in _file(tmp_path) and len(_file(tmp_path).splitlines()[1]) > 25
    assert len(shown) == 1 and "GAGAL" in shown[0]
    assert "RAHASIA" not in capsys.readouterr().out + _file(tmp_path) + shown[0]


def test_while_it_runs_no_old_word_stands_for_today(run, tmp_path):
    (tmp_path / "HASIL TERAKHIR.txt").write_text("26-12-2026 11:00\nBERHASIL. 51 tabel\n", encoding="utf-8")
    seen = []

    def during(url):
        seen.append(_file(tmp_path))
        return "BERHASIL. 51 tabel"

    assert run(during) == (0, [])
    assert "SEDANG BERJALAN" in seen[0] and "BERHASIL" not in seen[0]
    assert "BERHASIL" in _file(tmp_path)


def test_a_result_file_that_cannot_be_written_does_not_silence_the_message(run, tmp_path):
    (tmp_path / "HASIL TERAKHIR.txt").mkdir()   # stands for: open in another program, disk full
    code, shown = run(TimeoutError(), "--diam")
    assert code == 1 and "GAGAL" in shown[0]
    code, shown = run("BERHASIL. 51 tabel", "--diam")
    assert code == 0 and "tidak bisa ditulis" in shown[0]


def test_a_day_without_a_good_copy_is_said(run, tmp_path):
    assert run("BERHASIL. 51 tabel", "--diam") == (0, [])        # the first one ever, nothing missed
    proven = tmp_path / "alat" / "terakhir-berhasil.txt"
    good = datetime.now() - timedelta(days=4)
    proven.write_text(good.isoformat(timespec="minutes"), encoding="ascii")
    code, shown = run(TimeoutError(), "--diam", "--nanti-lagi")  # the task tries again: no message yet
    assert (code, shown) == (1, [])
    code, shown = run(TimeoutError(), "--diam")
    assert f"{good:%d-%m-%Y %H:%M}" in shown[0]
    code, shown = run("BERHASIL. 51 tabel", "--diam")
    assert code == 0 and "3 hari" in shown[0]
    assert run("BERHASIL. 51 tabel", "--diam") == (0, [])


def test_the_daily_task_tries_again_and_speaks_at_the_last_try(cadangan, tmp_path):
    """The real command of the task, in PowerShell, with waiting and the message replaced."""
    def tried(python, codes=""):
        log = tmp_path / "log.txt"
        log.write_text("", encoding="ascii")
        script = tmp_path / "it's here.py"
        script.write_text(
            "import sys\n"
            f"log = open(r'{log}', 'a+'); log.write(' '.join(sys.argv[1:]) + chr(10)); log.seek(0)\n"
            f"sys.exit({codes or [1]}[min(len(log.readlines()), {len(codes or [1])}) - 1])\n", encoding="utf-8")
        stand_ins = ("function Start-Sleep { }; function New-Object { [pscustomobject]@{} |"
                     " Add-Member ScriptMethod Popup { Write-Output ('POPUP ' + $args[0]) } -PassThru };"
                     " function Out-Null { process { Write-Host $_ } }; ")
        out = subprocess.run(["powershell", "-NoProfile", "-Command", stand_ins + cadangan.daily_command(python, script)],
                             capture_output=True, text=True, timeout=60)
        return log.read_text(encoding="ascii").splitlines(), "POPUP" in out.stdout

    quiet, loud = "--diam --nanti-lagi", "--diam"
    assert tried(sys.executable) == ([quiet] * 4 + [loud], False)            # the script itself shows the message
    assert tried(sys.executable, [1, 1, 0]) == ([quiet] * 3, False)
    assert tried(tmp_path / "gone" / "python.exe") == ([], True)              # nobody else could say it


def test_a_line_that_goes_silent_or_breaks_ends_with_a_sentence(cadangan, monkeypatch, small_db):
    monkeypatch.setattr(cadangan, "ONE_QUESTION_SECONDS", 1, raising=False)
    monkeypatch.setattr(backup_job, "DUMP_TIMEOUT_SECONDS", backup_job.DUMP_TIMEOUT_SECONDS)   # put back afterwards
    monkeypatch.setattr(get_settings(), "backup_database_url", None)
    monkeypatch.setattr(backup_job, "run_backup", lambda now, snapshot: SimpleNamespace(ok=True, path="x.dump"))

    async def silent(conn):
        await conn.fetchval("select pg_sleep(8)")

    async def broken(conn):
        conn.terminate()
        await conn.fetchval("select 1")

    for counting in (silent, broken):
        monkeypatch.setattr(drill_module, "fingerprints", counting)
        start = time.monotonic()
        with pytest.raises(cadangan.Gagal, match="putus atau diam"):
            asyncio.run(cadangan.back_up(drill_module, small_db))
        assert time.monotonic() - start < 5


# ── only a proven copy counts (siap-aman, after the second review) ───────────


@pytest.fixture
def whole_run(cadangan, monkeypatch, tmp_path, small_db):
    """back_up_and_prove() with a real dump of a small database into a folder that
    holds thirty proven copies; only the restore server is replaced."""
    _sql(small_db, "create table bayar (id int)", "insert into bayar values (1)")
    settings = get_settings()
    for name, value in {"backup_dir": str(tmp_path), "environment": "development", "backup_min_bytes": 1,
                        "backup_keep_daily": 30, "backup_database_url": None}.items():
        monkeypatch.setattr(settings, name, value)
    monkeypatch.setattr(backup_job, "REQUIRED_TABLES", ("bayar",))
    monkeypatch.setattr(backup_job, "DUMP_TIMEOUT_SECONDS", backup_job.DUMP_TIMEOUT_SECONDS)   # put back afterwards
    monkeypatch.setattr(cadangan, "load_drill", lambda: drill_module)
    monkeypatch.setattr(cadangan, "EmptyPostgres", lambda: nullcontext(SimpleNamespace(url="", app_url="")))

    async def no_cafes(conn):
        return []

    monkeypatch.setattr(drill_module, "cafe_totals", no_cafes)
    (tmp_path / "daily").mkdir()
    for day in range(1, 31):
        (tmp_path / "daily" / f"warung-pintar-202611{day:02d}T030000Z.dump").write_text("proven")

    def go(proof):
        async def drill(dump, *_):
            result = drill_module.Drill(dump=dump, scratch="x", totals=[])
            result.record("every row", 0, proof(dump), "not the same as the source: bayar")
            return result

        monkeypatch.setattr(drill_module, "drill", drill)
        return asyncio.run(cadangan.back_up_and_prove(small_db))

    return go


def _dumps(tmp_path):
    return sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*.dump"))


def _raise(exc):
    raise exc


def test_a_try_that_fails_never_costs_a_proven_copy(whole_run, cadangan, monkeypatch, tmp_path):
    """Five failed tries a day used to push out five good days and leave five files
    that look just like good ones."""
    proven = _dumps(tmp_path)
    assert len(proven) == 30
    with pytest.raises(cadangan.Gagal, match="uji pulihnya gagal"):
        whole_run(lambda dump: False)
    assert _dumps(tmp_path) == proven
    with pytest.raises(OSError):                                   # the laptop's own test server gives up
        whole_run(lambda dump: _raise(OSError("disk penuh")))
    assert _dumps(tmp_path) == proven

    real = drill_module.fingerprints

    async def cut(conn):
        conn.terminate()
        await conn.fetchval("select 1")

    monkeypatch.setattr(drill_module, "fingerprints", cut)         # the line breaks after the file is there
    with pytest.raises(cadangan.Gagal, match="putus atau diam"):
        whole_run(lambda dump: True)
    monkeypatch.setattr(drill_module, "fingerprints", real)
    assert _dumps(tmp_path) == proven
    assert backup_job.last_success(tmp_path) is None               # nor does the log call any of them good
    assert len([p for p in (tmp_path / "daily").iterdir() if p.suffix != ".dump"]) <= 1   # and they do not pile up


def test_a_proven_copy_gets_the_name_and_then_the_oldest_goes(whole_run, tmp_path):
    before = _dumps(tmp_path)
    seen = []
    said = whole_run(lambda dump: seen.append((dump.is_file(), _dumps(tmp_path))) or True)
    assert seen == [(True, before)]                                # until it is proven nothing changes
    after = _dumps(tmp_path)
    fresh = [name for name in after if name not in before]
    assert [name.split("/")[0] for name in fresh] == ["daily", "monthly"]
    assert set(before) - set(after) == {before[0]} and len(after) == 31
    assert Path(fresh[0]).name in said and "BERHASIL" in said
    assert backup_job.last_success(tmp_path)
    assert [p for p in (tmp_path / "daily").iterdir() if p.suffix != ".dump"] == []


@pytest.mark.parametrize("argv, popups", [((), 0), (("--diam", "--nanti-lagi"), 0), (("--diam",), 1)])
def test_a_second_backup_at_the_same_time_says_so_and_touches_nothing(run, cadangan, tmp_path, capsys, argv, popups):
    second = []

    def during(url):
        capsys.readouterr()
        mine = sys.argv
        sys.argv = ["cadangan.py", *argv]
        try:
            second.append((cadangan.main(), capsys.readouterr().out, _file(tmp_path)))
        finally:
            sys.argv = mine
        return "BERHASIL. 51 tabel"

    code, shown = run(during)
    assert code == 0 and "BERHASIL" in _file(tmp_path)
    code, words, file = second[0]
    assert code == 1 and "sedang berjalan" in words and "GAGAL" not in words
    assert "SEDANG BERJALAN" in file                               # still the word of the first one
    assert len(shown) == popups and all("sedang berjalan" in s for s in shown)
    assert run("BERHASIL. 51 tabel") == (0, [])                    # and the next one is free to go


def test_a_message_that_waits_for_a_click_does_not_stop_the_next_try(run, cadangan, monkeypatch):
    free = []
    monkeypatch.setattr(cadangan, "show_message", lambda words: free.append(cadangan.only_one()))
    run(TimeoutError(), "--diam")
    assert len(free) == 1 and free[0] is not None
    free[0].close()


def test_a_run_that_hangs_ends_itself_and_says_so(cadangan, tmp_path):
    """In a process of its own: the end of such a run is the end of the program."""
    code = (
        "import importlib.util, sys, time\n"
        f"spec = importlib.util.spec_from_file_location('cadangan', r'{cadangan.__file__}')\n"
        "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n"
        "m.WHOLE_RUN_SECONDS = 1\n"
        "m.fetch_tools = lambda: time.sleep(40)\n"
        "m.show_message = lambda words: print('POPUP', words)\n"
        "sys.argv = ['cadangan.py', '--diam']\n"
        "m.main()\n")
    start = time.monotonic()
    done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, encoding="utf-8",
                          env={**os.environ, "BACKUP_DIR": str(tmp_path), "PYTHONUTF8": "1"}, timeout=60)
    assert time.monotonic() - start < 35 and done.returncode == 1, done.stderr
    assert "POPUP" in done.stdout and "tidak selesai dalam" in _file(tmp_path)


def test_a_line_that_went_silent_is_not_asked_for_a_goodbye(cadangan, monkeypatch):
    """A polite close waits for an answer that will not come."""
    ended = []

    class Line:
        async def execute(self, *_):
            raise TimeoutError

        async def close(self, **_):
            ended.append("waits")

        def terminate(self):
            ended.append("cut")

    async def connect(*_, **__):
        return Line()

    monkeypatch.setattr(get_settings(), "backup_database_url", None)
    monkeypatch.setattr(backup_job, "DUMP_TIMEOUT_SECONDS", backup_job.DUMP_TIMEOUT_SECONDS)   # put back afterwards
    with pytest.raises(cadangan.Gagal, match="putus atau diam"):
        asyncio.run(cadangan.back_up(SimpleNamespace(connect=connect), "postgresql://u:p@h/db"))
    assert ended == ["cut"]


def test_a_restore_is_no_proof_of_todays_backup(run, cadangan, monkeypatch, tmp_path):
    proven = tmp_path / "alat" / "terakhir-berhasil.txt"
    (tmp_path / "daily").mkdir()
    (tmp_path / "daily" / "warung-pintar-20261101T030000Z.dump").write_text("x")
    monkeypatch.setenv("PULIHKAN_KE", "postgresql://u:p@h/db")

    async def restored(dump, target):
        return "BERHASIL. Database baru terisi"

    monkeypatch.setattr(cadangan, "restore_for_real", restored)
    assert run("BERHASIL.", "--pulihkan") == (0, [])
    assert not proven.exists()
    assert run("BERHASIL. 51 tabel") == (0, [])
    assert proven.exists()


# ── restoring never touches something that is in use ─────────────────────────


@pytest.fixture
def fill(cadangan, monkeypatch, small_db):
    """The real fill() up to the point where it starts to write tables."""
    class Reached(Exception):
        pass

    async def stop(url):
        raise Reached

    monkeypatch.setattr(drill_module, "apply_bootstrap", stop)

    def go():
        # The password the local role has anyway: with a guard gone, this test must
        # not change the login of every other database on this server.
        try:
            asyncio.run(cadangan.fill(drill_module, Path("x.dump"), small_db, "app_role", {}))
        except Reached:
            return "writes"
        except cadangan.Gagal as exc:
            return str(exc)

    return go


def _sql(url, *statements):
    async def go():
        conn = await drill_module.connect(url)
        try:
            for statement in statements:
                await conn.execute(statement)
        finally:
            await conn.close()

    asyncio.run(go())


def test_a_database_that_holds_something_is_never_filled(fill, small_db):
    _sql(small_db, "create table pesanan (id int)")
    assert "sudah ada isinya" in fill()


def test_a_server_that_an_app_already_uses_is_left_alone(fill, small_db):
    """Roles belong to the whole server: a new password for app_role would stop the
    café that runs on another database of it."""
    # The mark lies on the whole server: one left by a run of this test that was cut
    # off would make this one red for ever, and the guard blind.
    _sql(small_db, "comment on role app_role is null")
    assert "app_role sudah ada" in fill()                        # as on this machine, where it does
    _sql(small_db, "comment on role app_role is 'cadangan.py: pemulihan belum selesai'")
    try:
        assert fill() == "writes"                                # left by a run that was cut off: goes on
    finally:
        _sql(small_db, "comment on role app_role is null")


# ── on the owner's laptop, not in our shell (siap-pindah, after the review) ──


def test_the_tools_run_on_a_plain_windows(cadangan, monkeypatch):
    """A first install, then the whole empty Postgres with only System32 in PATH. Our own shell is Git Bash, which
    lends a missing DLL by accident; a new PowerShell window, a double click and the daily task do not."""
    monkeypatch.setenv("PATH", str(Path(os.environ["SystemRoot"]) / "System32"))
    cadangan.fetch_tools()
    for tool in ("pg_dump", "pg_restore"):
        subprocess.run([str(cadangan.TOOLS / "bin" / f"{tool}.exe"), "--version"], check=True, capture_output=True)

    async def ask(url):
        conn = await asyncpg.connect(url.replace("+asyncpg", ""))
        try:
            await conn.execute("create extension vector")
            return await conn.fetchval("select ('[1,2]'::vector <-> '[1,4]'::vector)::int")
        finally:
            await conn.close()

    with cadangan.EmptyPostgres() as empty:
        assert asyncio.run(ask(empty.url)) == 2


def test_an_earlier_set_without_the_missing_file_is_replaced(cadangan, monkeypatch, tmp_path):
    """The first version of this script left a set behind that only ran in our shell."""
    (cadangan.TOOLS / "bin").mkdir(parents=True)
    (cadangan.TOOLS / "bin" / "pg_dump.exe").write_bytes(b"old")
    packed = tmp_path / "x.whl"
    with zipfile.ZipFile(packed, "w") as made:
        for name in ("pg/bin/pg_dump.exe", "pg/bin/libwinpthread-1.dll"):
            made.writestr(name, "new")
    fetched = []

    def download(command, **_):
        fetched.append(command)
        shutil.copy(packed, Path(command[-1]) / "x.whl")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(cadangan, "WHEELS", [("pg==1", hashlib.sha256(packed.read_bytes()).hexdigest(), "pg/", "")])
    monkeypatch.setattr(cadangan.subprocess, "run", download)
    cadangan.fetch_tools()
    assert (cadangan.TOOLS / "bin" / "pg_dump.exe").read_bytes() == b"new"
    cadangan.fetch_tools()
    assert len(fetched) == 1            # complete now: nothing to fetch
