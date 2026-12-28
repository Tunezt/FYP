"""Cadangan data live, dari laptop pemilik: ambil, coba pulihkan, cocokkan.

    scripts\\cadangan.cmd                       ambil cadangan sekarang dan buktikan
    scripts\\cadangan.cmd --harian              lakukan sendiri tiap hari jam 11:00
    scripts\\cadangan.cmd --harian 20:30        jam lain
    scripts\\cadangan.cmd --harian mati         berhenti
    scripts\\cadangan.cmd --pulihkan            isi database BARU dari cadangan terakhir

One run is app.jobs.backup (the same job, log, month copies and retention) with
the proof attached. The dump is taken from one exported snapshot; at that same
moment every table of the source gets a fingerprint. The dump is then restored
into an empty Postgres that exists only for this run, on this machine, and every
table has to have the same fingerprint there. The books are checked on the copy
too (tests/test_invariants.py). Anything else than "BERHASIL" means there is no
new backup to trust: the file of such a run is called *.belum-terbukti, and no
older backup makes way for it. The result file says "SEDANG BERJALAN" from the first second
on, so what stands there is never yesterday's word for today.

It brings its own Postgres 18: pg_dump refuses a server newer than itself, the
hosted database is 17, and scripts/local-pg.py has 16. Those tools are built
without TLS, so they reach the live database through `tunnel` below, which
checks the server's certificate the same way the app does. They run with nothing
but what Windows has: what works from Git Bash alone does not work for the owner.

The address of the live database is MIGRATION_DATABASE_URL in
backend/.env.production (never committed); if it is not there, it is asked for
once and kept there. Tests set BACKUP_DATABASE_URL and BACKUP_DIR instead.
"""
from __future__ import annotations

import argparse
import asyncio
import ctypes
import getpass
import hashlib
import importlib.util
import os
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import zipfile
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from pathlib import Path
from urllib.parse import quote, urlsplit, urlunsplit

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
LIVE_ENV = BACKEND / ".env.production"
HOME = Path(os.environ.get("BACKUP_DIR") or Path.home() / "Cadangan Poernama")
TOOLS = HOME / "alat" / "pg18"
RESULT_FILE = HOME / "HASIL TERAKHIR.txt"
PROVEN_FILE = HOME / "alat" / "terakhir-berhasil.txt"
TASK = "Poernama-Cadangan"

# A run takes about a minute. These only end a run that would otherwise wait for ever.
ONE_QUESTION_SECONDS = 60
COPY_SECONDS = 600
WHOLE_RUN_SECONDS = 45 * 60
UNFINISHED = "cadangan.py: pemulihan belum selesai"

# From PyPI: package, hash of the file, what is taken out of it, and where that goes.
WHEELS = [
    # Postgres 18.6 with pgvector for Windows (PostgreSQL licence).
    ("pixeltable-pgserver==0.7.2", "c573765419c60e08f03b1f40b8e9e328779c94b7e5618b676e685514de311bd6",
     "pixeltable_pgserver/pginstall18/", ""),
    # That postgres.exe needs mingw-w64's libwinpthread-1.dll and the package forgot it (0.7.2 is the
    # newest). gmpy2 carries the same runtime file, unchanged (winpthreads: MIT and BSD licence).
    ("gmpy2==2.3.2", "5a1dc602064c7911cf74bd5c2adf0c95219ada3921b50d6f2a81e532bbee6008",
     "gmpy2.libs/libwinpthread-1.dll", "bin/libwinpthread-1.dll"),
]


class Gagal(Exception):
    """Said to the owner as it is."""


def reason(exc: BaseException) -> str:
    """One sentence for the owner. An error nobody expected is named by its kind and
    place only: its text may hold an address with the password in it."""
    if isinstance(exc, KeyboardInterrupt):
        return "dihentikan sebelum selesai."
    if isinstance(exc, (Gagal, OSError)) and str(exc):
        return str(exc)
    spot = traceback.extract_tb(exc.__traceback__)[-1]
    return (f"ada kesalahan yang tidak terduga ({type(exc).__name__}, {Path(spot.filename).name} "
            f"baris {spot.lineno}). Kirim tulisan ini ke teknisi.")


@contextmanager
def line_to(which: str):
    """A line that breaks or goes silent halfway, said as that."""
    import asyncpg

    try:
        yield
    except (TimeoutError, ConnectionError, asyncpg.PostgresConnectionError, asyncpg.InterfaceError) as exc:
        raise Gagal(f"sambungan ke {which} putus atau diam di tengah jalan ({type(exc).__name__}). "
                    "Cek internet, lalu jalankan lagi.") from exc


# -- what the run needs --------------------------------------------------------

def fetch_tools() -> None:
    if all((TOOLS / "bin" / name).is_file() for name in ("pg_dump.exe", "libwinpthread-1.dll")):
        return
    print("Menyiapkan alat cadangan (sekali saja, sekitar 30 MB) ...")
    fresh = TOOLS.with_name("pg18-baru")
    for package, sha256, taken, place in WHEELS:
        with tempfile.TemporaryDirectory() as tmp:
            got = subprocess.run(
                [sys.executable, "-m", "pip", "download", package, "--no-deps", "--only-binary=:all:",
                 "--python-version", "3.13", "--platform", "win_amd64", "-q", "-d", tmp],
                capture_output=True, text=True,
            )
            wheel = next(Path(tmp).glob("*.whl"), None)
            if got.returncode or wheel is None:
                raise Gagal("alat cadangan tidak bisa diunduh. Cek internet, lalu jalankan lagi.")
            if hashlib.sha256(wheel.read_bytes()).hexdigest() != sha256:
                raise Gagal("alat cadangan yang terunduh bukan file yang seharusnya, jadi tidak dipakai.")
            with zipfile.ZipFile(wheel) as packed:
                for name in packed.namelist():
                    if name.startswith(taken) and not name.endswith("/"):
                        target = fresh / (place + name[len(taken):])
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(packed.read(name))
    shutil.rmtree(TOOLS, ignore_errors=True)   # an earlier set without that file
    fresh.rename(TOOLS)


def ask_address(question: str) -> str:
    print(question)
    print('Bentuknya "postgresql://postgres.xxxx:sandi@....pooler.supabase.com:5432/postgres".')
    print("Yang ditempel tidak kelihatan di layar. Klik kanan untuk menempel, lalu Enter.")
    return getpass.getpass("Alamat database: ").strip()


def session_address(url: str) -> str:
    """Supabase's pooler on 6543 cannot serve pg_dump; the same one on 5432 can."""
    parts = urlsplit(url)
    if parts.scheme not in {"postgresql", "postgres", "postgresql+asyncpg"} or not parts.hostname:
        raise Gagal("itu bukan alamat database. Alamatnya diawali postgresql://")
    if parts.hostname.endswith(".pooler.supabase.com") and parts.port == 6543:
        parts = parts._replace(netloc=parts.netloc.removesuffix(":6543") + ":5432")
    return urlunsplit(parts._replace(scheme="postgresql+asyncpg", query=""))


def live_address(may_ask: bool) -> str:
    if os.environ.get("BACKUP_DATABASE_URL"):
        return os.environ["BACKUP_DATABASE_URL"]
    from dotenv import dotenv_values

    known = dotenv_values(LIVE_ENV).get("MIGRATION_DATABASE_URL") if LIVE_ENV.is_file() else None
    if known:
        return session_address(known)
    if not may_ask:
        raise Gagal(f"alamat database live belum ada di {LIVE_ENV}. Jalankan cadangan.cmd sekali dengan tangan.")
    given = session_address(ask_address("Tempel isi MIGRATION_DATABASE_URL dari Railway (project, service API, tab Variables)."))
    with LIVE_ENV.open("a", encoding="utf-8") as handle:
        handle.write(f"\nMIGRATION_DATABASE_URL={given}\n")
    return given


def load_drill():
    """scripts/restore-drill.py. It reads the settings when imported, so it is
    loaded only after main() has put the backup's own settings in place."""
    spec = importlib.util.spec_from_file_location("restore_drill", ROOT / "scripts" / "restore-drill.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def without_channel_binding(message: bytes) -> bytes:
    """The server's list of ways to log in, minus the one tied to the TLS
    connection itself: the tools do not see that connection."""
    if message[:1] != b"R" or message[5:9] != struct.pack("!i", 10):
        return message
    ways = [way for way in message[9:].split(b"\0") if way and not way.endswith(b"-PLUS")]
    body = message[5:9] + b"".join(way + b"\0" for way in ways) + b"\0"
    return b"R" + struct.pack("!i", len(body) + 4) + body


@asynccontextmanager
async def tunnel(url: str):
    """The hosted database as if it were on this machine: verified TLS from here to
    the server, plain only between two programs on this laptop."""
    from app.core.config import get_settings
    from app.core.db import ssl_context_for

    parts = urlsplit(url)
    context = ssl_context_for(url.replace("postgresql+asyncpg://", "postgresql://"), get_settings().database_ssl_root_cert)
    if context is None:
        yield url
        return

    async def copy(source: asyncio.StreamReader, target: asyncio.StreamWriter) -> None:
        while data := await source.read(65536):
            target.write(data)
            await target.drain()
        target.close()

    async def serve(tool_in: asyncio.StreamReader, tool_out: asyncio.StreamWriter) -> None:
        live_out = None
        try:
            head = await tool_in.readexactly(8)
            while struct.unpack("!i", head[4:])[0] in (80877103, 80877104):   # "TLS?" and "GSS?": not needed here
                tool_out.write(b"N")
                head = await tool_in.readexactly(8)
            live_in, live_out = await asyncio.open_connection(parts.hostname, parts.port or 5432)
            live_out.write(struct.pack("!ii", 8, 80877103))
            if await live_in.readexactly(1) != b"S":
                raise ConnectionError("server offers no TLS")
            await live_out.start_tls(context, server_hostname=parts.hostname)
            live_out.write(head + await tool_in.readexactly(struct.unpack("!i", head[:4])[0] - 8))
            first = await live_in.readexactly(5)
            first += await live_in.readexactly(struct.unpack("!i", first[1:])[0] - 4)
            tool_out.write(without_channel_binding(first))
            await asyncio.gather(copy(tool_in, live_out), copy(live_in, tool_out))
        except (OSError, EOFError) as exc:   # the tool reports it as a lost connection
            print(f"  sambungan ke database live putus: {type(exc).__name__}: {exc}")
        finally:
            for end in (tool_out, live_out):
                if end is not None:
                    end.close()

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    try:
        port = server.sockets[0].getsockname()[1]
        login = parts.netloc.rpartition("@")[0]
        yield urlunsplit(parts._replace(netloc=f"{login}@127.0.0.1:{port}"))
    finally:
        server.close()


class EmptyPostgres:
    """A Postgres on this machine that exists for one run: new, empty, on a free
    port, with a password nobody knows, and gone afterwards."""

    def __enter__(self) -> EmptyPostgres:
        # A run that was cut off (window closed, laptop off) could not clean up its copy.
        for left in (HOME / "alat").glob("uji-*"):
            if time.time() - left.stat().st_mtime > 2 * WHOLE_RUN_SECONDS:
                self.folder = left
                self.__exit__()
        self.folder = Path(tempfile.mkdtemp(prefix="uji-", dir=HOME / "alat"))
        password = secrets.token_hex(16)
        words = self.folder / "pw"
        words.write_text(password, encoding="ascii")
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        try:
            self._tool("initdb", "-D", self.folder / "data", "-U", "postgres", "--auth=scram-sha-256",
                       f"--pwfile={words}", "-E", "UTF8", "--locale=C")
            words.unlink()
            self._tool("pg_ctl", "-D", self.folder / "data", "-l", self.folder / "log.txt",
                       "-o", f"-p {port} -c listen_addresses=127.0.0.1", "-w", "start")
        except BaseException:
            self.__exit__()
            raise
        self.url = f"postgresql+asyncpg://postgres:{password}@127.0.0.1:{port}/postgres"
        self.app_url = f"postgresql+asyncpg://app_role:app_role@127.0.0.1:{port}/postgres"
        return self

    def __exit__(self, *_: object) -> None:
        self._tool("pg_ctl", "-D", self.folder / "data", "-m", "immediate", "-w", "stop", check=False)
        shutil.rmtree(self.folder, ignore_errors=True)

    @staticmethod
    def _tool(name: str, *args: object, check: bool = True) -> None:
        # No pipes: the server would inherit them and keep this process waiting.
        done = subprocess.run([str(TOOLS / "bin" / f"{name}.exe"), *map(str, args)], stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if check and done.returncode:
            raise Gagal(f"database percobaan di laptop ini tidak mau jalan ({name}, kode {done.returncode}).")


# -- the run -------------------------------------------------------------------

# About what is in the data, not about whether the copy is the same: said, but
# a true copy of a database with an odd row in it is still a good backup.
ABOUT_THE_DATA = {"schema revision", "invariants"}


def verdict_on(result) -> tuple[list[str], list[str]]:
    broken, notes = [], []
    for phase in result.phases:
        if phase.ok:
            continue
        if phase.name not in ABOUT_THE_DATA:
            broken.append(f"{phase.name}: {phase.detail}")
        elif phase.name == "invariants":
            named = [line.split("::")[1].split(" ")[0] for line in phase.detail.splitlines()
                     if line.startswith("FAILED") and "::" in line]
            notes.append("Catatan: salinannya sama, tapi pemeriksaan buku menemukan sesuatu di datanya "
                         f"({', '.join(named) or 'lihat test_invariants.py'}). Kasih tahu teknisi.")
        else:
            notes.append(f"Catatan: versi database tidak sama dengan versi aplikasi di laptop ini ({phase.detail}).")
    return broken, notes


def rupiah(value: object) -> str:
    return f"{float(value):,.0f}".replace(",", ".")


def show_totals(totals: list[tuple]) -> list[str]:
    lines = []
    for name, _id, orders, paid, debit, credit, stock in totals:
        lines.append(f"  {name}: {orders} pesanan, dibayar Rp{rupiah(paid)}, "
                     f"buku debit Rp{rupiah(debit)} / kredit Rp{rupiah(credit)}, stok {stock}")
    return lines


async def back_up(drill, url: str) -> tuple[object, dict, list[tuple]]:
    from app.core.config import get_settings
    from app.jobs import backup

    try:
        conn = await drill.connect(url, command_timeout=ONE_QUESTION_SECONDS)
    except Exception as exc:
        raise Gagal(f"database live tidak bisa dihubungi ({type(exc).__name__}). "
                    "Cek internet dan MIGRATION_DATABASE_URL.") from exc
    # run_backup reads its address from the settings.
    get_settings().backup_database_url = url
    backup.DUMP_TIMEOUT_SECONDS = COPY_SECONDS
    try:
        with line_to("database live"):
            await conn.execute("begin isolation level repeatable read read only")
            snapshot = await conn.fetchval("select pg_export_snapshot()")
            result = await asyncio.to_thread(backup.run_backup, None, snapshot)
            if not result.ok:
                raise Gagal(f"cadangan tidak jadi: {result.error}")
            return result, await drill.fingerprints(conn), await drill.cafe_totals(conn)
    finally:
        conn.terminate()   # a polite goodbye would wait for an answer on a line that went silent


async def back_up_and_prove(url: str) -> str:
    from app.jobs import backup

    drill = load_drill()
    print("Mengambil cadangan dari database live ...")
    async with tunnel(url) as near:
        copy, expected, totals = await back_up(drill, near)
    print("Memulihkannya ke database kosong di laptop ini dan mencocokkan ...")
    with EmptyPostgres() as empty:
        result = await drill.drill(Path(copy.path), empty.url, empty.app_url, None, False, expected)
    broken, notes = verdict_on(result)
    if not broken and result.totals != totals:
        broken = ["total per kafe tidak sama"]
    if broken:
        raise Gagal(f"filenya ada ({copy.path}) tapi uji pulihnya gagal, jadi bukan cadangan: " + " | ".join(broken))
    dump = Path(backup.accept(copy).path)
    backup.append_run_log(HOME, copy.as_record())
    rows = sum(n for n, _ in expected.values())
    return "\n".join([
        f"BERHASIL. {len(expected)} tabel, {rupiah(rows)} baris, semuanya sama persis setelah dipulihkan.",
        *show_totals(totals),
        f"File: {dump} ({dump.stat().st_size / 1024:,.0f} KB)",
        *notes,
        "Foto nota tidak ikut: fotonya di Storage Supabase, bukan di database.",
    ])


async def restore_for_real(dump: Path, target: str) -> str:
    """Fills a new, empty database. Never touches one that already has tables."""
    drill = load_drill()
    if not dump.is_file():
        raise Gagal(f"file cadangan tidak ada: {dump}")
    print(f"Mencoba dulu {dump.name} di laptop ini ...")
    with EmptyPostgres() as empty:
        tried = await drill.drill(dump, empty.url, empty.app_url, None, False)
    broken, notes = verdict_on(tried)
    if broken:
        raise Gagal("cadangan ini rusak, pakai yang sebelumnya: " + " | ".join(broken))

    password = secrets.token_urlsafe(24)
    async with tunnel(target) as near:
        with line_to("database baru"):
            totals = await fill(drill, dump, near, password, tried.prints)

    parts = urlsplit(target)
    project = (parts.username or "").partition(".")[2]
    role = "app_role" + (f".{project}" if project else "")
    app_url = urlunsplit(parts._replace(
        netloc=f"{role}:{quote(password, safe='')}@{parts.hostname}:{parts.port or 5432}"))
    note = HOME / "ALAMAT DATABASE BARU.txt"
    note.write_text(f"DATABASE_URL={app_url}\nMIGRATION_DATABASE_URL={target}\n", encoding="utf-8")
    return "\n".join([
        "BERHASIL. Database baru terisi dan sama persis dengan cadangan.",
        *show_totals(totals),
        *notes,
        f"Tinggal: tempel dua baris di {note} ke Railway (Variables), lalu hapus file itu.",
        "Foto nota lama tidak ikut. Foto baru butuh SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY dan bucket "
        "'receipts' (private) dari project baru.",
    ])


async def fill(drill, dump: Path, target: str, password: str, prints: dict) -> list[tuple]:
    try:
        conn = await drill.connect(target)
    except Exception as exc:
        raise Gagal(f"database baru tidak bisa dihubungi ({type(exc).__name__}). Cek alamat dan sandinya.") from exc
    try:
        if await drill.table_names(conn):
            raise Gagal("database tujuan sudah ada isinya, jadi tidak disentuh. Bikin project Supabase baru yang kosong.")
        # Roles belong to the whole server: a new password here would lock out an app that
        # runs on another database of it. Only one that an unfinished run left is ours.
        found = await conn.fetchval(
            "select coalesce(shobj_description(oid, 'pg_authid'), '') from pg_roles where rolname = 'app_role'")
        if found not in (None, UNFINISHED):
            raise Gagal("server ini sudah dipakai aplikasi (app_role sudah ada), jadi tidak disentuh: sandinya akan "
                        "ikut keganti dan aplikasi yang jalan di situ mati. Bikin project Supabase baru yang kosong.")
        # Before db-bootstrap.sql, which would create the role with its example password.
        await conn.execute(f"{'create' if found is None else 'alter'} role app_role login password '{password}';"
                           f"comment on role app_role is '{UNFINISHED}'")
    finally:
        await conn.close()
    print("Mengisi database baru ...")
    await drill.apply_bootstrap(target)
    await drill.prepare_vector(dump, target)
    done = await asyncio.to_thread(drill.restore, dump, target)
    if done.returncode:
        raise Gagal("database baru tidak jadi diisi (tetap kosong): " + (done.stderr or "").strip()[:400])
    conn = await drill.connect(target)
    try:
        same = await drill.fingerprints(conn) == prints
        totals = await drill.cafe_totals(conn)
        if same:
            await conn.execute("comment on role app_role is null")
    finally:
        await conn.close()
    if not same:
        raise Gagal("isi database baru tidak sama dengan cadangan. Jangan dipakai.")
    return totals


# -- every day -----------------------------------------------------------------

def quoted(value: object) -> str:
    return str(value).replace("'", "''")


def daily_command(python: object, script: object) -> str:
    """Five tries within about an hour; only the last one says on the screen that it
    failed. When Windows does not start Python at all (it sometimes refuses for a few
    minutes, or the folder was moved), this command says so itself."""
    return (
        f"foreach ($wait in 0,600,600,600,1800) {{ Start-Sleep $wait; $global:LASTEXITCODE = 99;"
        f" $quiet = @(if ($wait -ne 1800) {{ '--nanti-lagi' }});"
        f" & '{quoted(python)}' '{quoted(script)}' --diam @quiet; if ($LASTEXITCODE -eq 0) {{ exit }} }};"
        " if ($LASTEXITCODE -ne 1) { (New-Object -ComObject WScript.Shell).Popup('Cadangan data Poernama hari ini"
        " GAGAL: programnya tidak mau jalan. Klik dua kali scripts\\cadangan.cmd, atau kasih tahu teknisi.',"
        " 0, 'Cadangan Poernama', 4144) | Out-Null }"
    )


def schedule(at: str) -> str:
    def ps(script: str) -> None:
        done = subprocess.run(["powershell", "-NoProfile", "-Command", "$ErrorActionPreference='Stop'; " + script],
                              capture_output=True, text=True)
        if done.returncode:
            raise Gagal("Windows menolak jadwalnya: " + (done.stderr or "").strip()[:300])

    if at == "mati":
        ps(f"Unregister-ScheduledTask -TaskName '{TASK}' -Confirm:$false")
        return "Cadangan harian dimatikan."
    try:
        at = datetime.strptime(at, "%H:%M").strftime("%H:%M")
    except ValueError:
        raise Gagal("jamnya ditulis seperti 11:00") from None

    inner = quoted(daily_command(sys.executable, Path(__file__).resolve()))
    ps(
        f"$a = New-ScheduledTaskAction -Execute powershell.exe -Argument ('-NoProfile -WindowStyle Hidden -Command \"{inner}\"');"
        f"$t = New-ScheduledTaskTrigger -Daily -At '{at}';"
        # Without internet it runs too: that day has no copy either, and has to be said.
        "$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries"
        " -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 8);"
        f"Register-ScheduledTask -TaskName '{TASK}' -Action $a -Trigger $t -Settings $s -Force | Out-Null"
    )
    return (f"Cadangan jalan sendiri tiap hari jam {at} waktu laptop ini, atau begitu laptop nyala "
            "kalau jam itu mati. Kalau gagal, dicoba lagi sampai lima kali dalam sejam, lalu muncul pesan di layar. "
            f"Hasil: {RESULT_FILE}")


def only_one():
    """The lock of this folder, or None when another run has it. Windows lets go of it
    by itself however that run ends, so nothing has to be cleaned up."""
    import msvcrt

    path = HOME / "alat" / "sedang-jalan.kunci"
    path.parent.mkdir(exist_ok=True)
    lock = path.open("a+b")
    try:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        lock.close()
        return None
    return lock


def show_message(words: str) -> None:
    ctypes.windll.user32.MessageBoxW(0, words, "Cadangan Poernama", 0x40030)   # warning sign, on top


def write_result(words: str) -> bool:
    try:
        RESULT_FILE.write_text(f"{datetime.now():%d-%m-%Y %H:%M}\n{words}\n", encoding="utf-8")
        return True
    except OSError as exc:   # open in another program, disk full
        print(f"{RESULT_FILE.name} tidak bisa ditulis ({type(exc).__name__}), jadi isinya bukan dari sekarang.")
        return False


def last_proven() -> datetime | None:
    try:
        return datetime.fromisoformat(PROVEN_FILE.read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return None


def finish(verdict: str, args: argparse.Namespace) -> int:
    """However a run ends, it ends here: on the screen, in the file, and for the daily
    task in a message when there is something the owner has to know."""
    ok = verdict.startswith("BERHASIL")
    before = last_proven()
    missed = (datetime.now().date() - before.date()).days - 1 if before else 0
    if before and not ok:
        verdict += f"\nCadangan terakhir yang terbukti baik: {before:%d-%m-%Y %H:%M}."
    print("\n" + verdict)
    written = write_result(verdict)
    if ok and args.pulihkan is None:
        try:
            PROVEN_FILE.parent.mkdir(exist_ok=True)
            PROVEN_FILE.write_text(datetime.now().isoformat(timespec="minutes"), encoding="ascii")
        except OSError as exc:
            print(f"{PROVEN_FILE.name} tidak bisa ditulis ({type(exc).__name__}).")
    if args.lock:   # before any message: that one waits for a click, and the click may be a new try
        args.lock.close()
    if args.nanti_lagi:
        return 0 if ok else 1
    if args.diam and not ok:
        show_message(f"Cadangan data Poernama hari ini {verdict[:700]}")
    elif args.diam and missed > 0:
        show_message(f"Cadangan data Poernama hari ini BERHASIL, tapi {missed} hari sebelumnya tidak ada cadangan "
                     f"(yang terakhir {before:%d-%m-%Y}). Nyalakan laptop tiap hari sekitar jam cadangan.")
    elif args.diam and not written:
        show_message(f"Cadangan data Poernama hari ini BERHASIL, tapi {RESULT_FILE.name} tidak bisa ditulis. "
                     "Tutup dulu file itu kalau sedang terbuka.")
    return 0 if ok else 1


def give_up(args: argparse.Namespace) -> None:
    args.nanti_lagi = False
    code = finish(f"GAGAL. tidak selesai dalam {WHOLE_RUN_SECONDS // 60} menit, jadi dihentikan.", args)
    sys.stdout and sys.stdout.flush()
    os._exit(code)   # whatever it waits for cannot be woken up


def main() -> int:
    if sys.stdout is not None and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")   # a cafe's name may hold what this console cannot show
    parser = argparse.ArgumentParser(description="Cadangan data live Poernama.")
    parser.add_argument("--harian", nargs="?", const="11:00", metavar="JAM", help="jalan sendiri tiap hari (atau: mati)")
    parser.add_argument("--pulihkan", nargs="?", const="", metavar="FILE", help="isi database baru yang kosong")
    parser.add_argument("--diam", action="store_true", help="dipakai jadwal harian: tidak bertanya, pesan kalau gagal")
    parser.add_argument("--nanti-lagi", action="store_true", help="dipakai jadwal harian: masih akan dicoba lagi, jadi jangan ada pesan dulu")
    args = parser.parse_args()
    args.lock = None
    chosen = Path(args.pulihkan).resolve() if args.pulihkan else None
    limit = threading.Timer(WHOLE_RUN_SECONDS, give_up, [args])
    limit.daemon = True
    try:
        HOME.mkdir(parents=True, exist_ok=True)
        if args.harian:
            live_address(may_ask=True)
            print(schedule(args.harian))
            return 0
        args.lock = only_one()
        if args.lock is None:   # the result file belongs to the other one
            words = ("Cadangan (atau pemulihan) lain sedang berjalan di laptop ini, jadi yang ini tidak dijalankan. "
                     f"Tunggu beberapa menit, hasilnya nanti ada di {RESULT_FILE}.")
            print(words)
            if args.diam and not args.nanti_lagi:
                show_message(words)
            return 1
        write_result("SEDANG BERJALAN, belum ada hasil. Kalau satu jam lagi tulisan ini masih ada, cadangannya tidak jadi: "
                     "jalankan scripts\\cadangan.cmd.")
        limit.start()
        fetch_tools()
        # The backup job reads these; set before the app's settings are first loaded.
        os.environ.update(BACKUP_DIR=str(HOME), PG_BIN_DIR=str(TOOLS / "bin"), ENVIRONMENT="development")
        sys.path.insert(0, str(BACKEND))
        os.chdir(BACKEND)
        if args.pulihkan is None:
            url = live_address(may_ask=not args.diam)
            verdict = asyncio.run(back_up_and_prove(url))
        else:
            dumps = sorted((HOME / "daily").glob("warung-pintar-*.dump"))
            if not chosen and not dumps:
                raise Gagal(f"belum ada cadangan di {HOME}")
            target = os.environ.get("PULIHKAN_KE") or session_address(ask_address(
                "Tempel alamat database BARU yang masih kosong (Supabase, tombol Connect, Session pooler)."))
            verdict = asyncio.run(restore_for_real(chosen or dumps[-1], target))
    except BaseException as exc:   # also Ctrl+C and a wrong Python: every end is said
        verdict = f"GAGAL. {reason(exc)}"
    limit.cancel()
    return finish(verdict, args)


if __name__ == "__main__":
    raise SystemExit(main())
