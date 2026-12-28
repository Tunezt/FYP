"""Hari pindah ke versi baru, dari laptop pemilik. Tidak bisa dibuka dari aplikasi.

    scripts\\kafe-live.cmd periksa                       lihat saja, tidak mengubah apa pun
    scripts\\kafe-live.cmd zona <nomor pemilik> WITA     jam kafe itu jadi WITA (atau WIB, WIT)
    scripts\\kafe-live.cmd kosongkan <nomor pemilik>     hitung data contoh yang akan dihapus, belum menghapus
    scripts\\kafe-live.cmd kosongkan <nomor pemilik> --hapus     hapus, setelah nama kafenya diketik

"Nothing is deleted" in this repo is about real business data. `kosongkan` exists for one case: the
month of invented sales that was put into the real cafe before it opened. So it refuses the demo cafe,
a cafe that was not counted first, and one that the till has really been selling in, wants a proven
backup of the last hour, holds the cafe's own row so that no sale can come in between, and checks
before it saves that every other cafe is untouched. The cafe's row itself stays: the printer keys and
till links carry its id and pairing_generation.

The address of the database is the one scripts/cadangan.py uses.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parent.parent / "backend")]
import cadangan  # noqa: E402
from cadangan import Gagal, rupiah  # noqa: E402

ZONES = {"WIB": "Asia/Jakarta", "WITA": "Asia/Makassar", "WIT": "Asia/Jayapura"}
BACKUP_AGE = timedelta(hours=1)
# The invented sales have no client_ref; every sale of a real till page has one. A few tests are
# fine, a cafe that trades is not.
REAL_SALES = 50
EXAMPLE_PINS = ("1234", "2345", "3456", "4567", "0000", "1111")
# Which cafe the last count was of. Only that one, still with that name, can be emptied.
COUNTED_FILE = cadangan.HOME / "alat" / "kosongkan-dihitung.json"
# A change holds the cafe's row, and every sale needs that row. When this laptop goes silent, the
# database itself ends the change after so many seconds and the till can save again.
SILENT_SECONDS = 30
LOOK_AGAIN_SECONDS = 120
SALE_SECONDS = 15   # how long a change waits for a sale that is being saved

# Children before parents. Together with KEEP this names every table that belongs to a cafe.
TAKE = [
    ("kitchen_line_events", None), ("kitchen_events", None), ("approvals", "persetujuan PIN"), ("print_jobs", "kertas di antrean dan riwayat cetak"),
    ("promo_applications", None), ("voucher_redemptions", "pemakaian voucher"), ("order_line_modifiers", None), ("payments", "pembayaran"),
    ("order_lines", None), ("points_movements", "catatan poin"), ("orders", "pesanan dan penjualan"), ("sales_legacy", None),
    ("cash_movements", "catatan kas"), ("journal_lines", None), ("journal_entries", "catatan buku"), ("shifts", "shift kasir"),
    ("goods_receipt_lines", None), ("goods_receipts", "barang masuk"), ("po_lines", None), ("purchase_orders", "pesanan ke supplier"),
    ("expenses", "pengeluaran"), ("receipts", "nota belanja"), ("stock_movements", "catatan stok"), ("alerts", "peringatan"),
    ("metric_baselines", None), ("pending_confirmations", None), ("service_number_counters", "nomor urut pesanan"),
    ("vouchers", "voucher"), ("customers", "pelanggan"),
]
KEEP = [
    "staff", "items", "item_variants", "modifier_groups", "modifiers", "uoms", "uom_conversions", "recipe_lines", "suppliers", "accounts",
    "posting_rules", "pricing_settings", "loyalty_settings", "promos", "promo_conditions", "print_devices", "pin_attempts", "request_logs",
]
# Written by every tablet and request, also while this runs, so a change there says nothing about the removal.
BUSY = {"print_devices", "pin_attempts", "request_logs"}


class BelumPasti(Gagal):
    """The answer to COMMIT was lost and the database cannot be asked: neither yes nor no would be true."""


async def rows(conn, query: str, *values) -> list:
    return await conn.fetch(query, *values)


async def connect():
    return await cadangan.load_drill().connect(cadangan.live_address(may_ask=True), command_timeout=60)


async def was_saved(change: str) -> bool | None:
    """The database's own word about a change whose COMMIT got no answer. None: it could not be asked."""
    until = time.monotonic() + LOOK_AGAIN_SECONDS
    try:
        while time.monotonic() < until:
            try:
                conn = await connect()
                try:
                    state = await conn.fetchval("select pg_xact_status($1::text::xid8)", change)
                finally:
                    conn.terminate()
                if state != "in progress":
                    return state == "committed"
            except Exception:   # still no line
                pass
            await asyncio.sleep(2)
    except asyncio.CancelledError:   # Ctrl+C while waiting
        pass
    return None


@asynccontextmanager
async def one_change(conn, nothing: str, look: str):
    """Saved whole or not at all, never keeps the cafe waiting for long, and says which of the two it was.
    `nothing` is said when nothing changed, `look` is the command that shows it."""
    import asyncpg

    broken = (OSError, TimeoutError, asyncpg.PostgresConnectionError, asyncpg.InterfaceError)
    saving = False
    try:
        async with conn.transaction():
            await conn.execute(f"set local idle_in_transaction_session_timeout = '{SILENT_SECONDS}s'; set local lock_timeout = '{SALE_SECONDS}s'")
            change = await conn.fetchval("select pg_current_xact_id()::text")
            try:
                yield
            except broken:
                conn.terminate()   # taking the change back over a silent line would wait for ever; the database does it
                raise
            saving = True
    except BaseException as exc:
        if saving:
            print("\nSambungan putus tepat waktu menyimpan. Database ditanya lagi, paling lama 2 menit ...")
            saved = await was_saved(change)
            if saved is None:
                raise BelumPasti("sambungan putus tepat waktu menyimpan, dan database belum bisa ditanya lagi. "
                                 f"Kalau internet sudah jalan, lihat hasilnya dengan: scripts\\kafe-live.cmd {look}") from exc
            if not saved:
                raise Gagal(f"sambungan putus tepat waktu menyimpan. Sudah dicek ke database: {nothing} Ulangi.") from exc
        elif isinstance(exc, (asyncpg.LockNotAvailableError, asyncpg.DeadlockDetectedError)):
            raise Gagal(f"masih ada yang sedang disimpan di kafe ini (kasir, HP tamu, atau dasbor). {nothing} "
                        "Pastikan tidak ada yang memakai kasir, tunggu satu menit, lalu ulangi.") from exc
        elif isinstance(exc, broken):
            raise Gagal(f"sambungan ke database putus atau diam di tengah jalan ({type(exc).__name__}). {nothing} "
                        "Kasir bisa menyimpan lagi paling lama satu menit lagi. Cek internet, lalu ulangi.") from exc
        else:
            raise


def is_demo(cafe) -> bool:
    return re.search(r"\bdemo\b", cafe["name"], re.IGNORECASE) is not None


async def the_cafe(conn, phone: str, lock: str = ""):
    from app.whatsapp.client import normalize_phone, to_international_phone

    found = await conn.fetch("select * from businesses where owner_phone = any($1::text[])" + lock,
                             [phone, normalize_phone(phone), to_international_phone(phone)])
    if len(found) != 1:
        raise Gagal(f"tidak ada kafe dengan nomor pemilik {phone}. Lihat nomornya di hasil 'periksa'.")
    return found[0]


async def look(conn) -> str:
    """Everything worth knowing before the version changes. Only reads."""
    from app.core.security import verify_pin

    out = [f"Versi database: {await conn.fetchval('select version_num from alembic_version')}",
           f"Postgres: {await conn.fetchval('show server_version')}, isi {await conn.fetchval('select pg_size_pretty(pg_database_size(current_database()))')}"]
    for cafe in await rows(conn, "select * from businesses order by created_at, id"):
        me = cafe["id"]
        zone = next((k for k, v in ZONES.items() if v == cafe["timezone"]), cafe["timezone"])
        if is_demo(cafe):
            out += ["", f"== {cafe['name']}: kafe contoh, tidak ada yang perlu dibetulkan di sini"]
            continue
        out += ["", f"== {cafe['name']}", f"   nomor pemilik {cafe['owner_phone']}, jam {zone}, bahasa {cafe['language_preference']}, "
                f"nomor sambungan tablet {cafe['pairing_generation']}",
                "   struk setelah bayar: " + ("kasir ditanya dulu, tekan Kertas supaya keluar" if cafe["receipt_mode"] == "ask" else "langsung keluar")]
        n, first, last, real = await conn.fetchrow(
            "select count(*), min(sold_at), max(sold_at), count(client_ref) from orders where business_id = $1", me)

        def at(moment, clock=ZoneInfo(cafe["timezone"])):
            return f"{moment.astimezone(clock):%d-%m-%Y %H:%M}" if moment else "-"
        out.append(f"   penjualan: {n}, dari {at(first)} sampai {at(last)}; {real} di antaranya diketik di layar kasir")
        for p in await rows(conn, "select printer, device, state, last_seen_at, now() - last_seen_at > interval '5 minutes' as quiet "
                                  "from print_devices where business_id = $1 order by printer, last_seen_at desc", me):
            out.append(f"   printer {'depan' if p['printer'] == 'front' else 'dapur'} ({p['device']}): {p['state']}, terakhir lapor "
                       f"{at(p['last_seen_at'])}{'  <-- DIAM' if p['quiet'] else ''}")
        for p in await rows(conn, "select status, evidence, count(*) as n from print_jobs where business_id = $1 and created_at > now() - interval '30 days' "
                                  "group by 1, 2 order by 1, 2", me):
            out.append(f"   kertas 30 hari terakhir: {p['n']} {p['status']}{' (' + p['evidence'] + ')' if p['evidence'] else ''}")
        for s in await rows(conn, "select s.name, h.opened_at from shifts h join staff s on s.id = h.staff_id where h.business_id = $1 and h.status = 'open'", me):
            out.append(f"   SHIFT MASIH BUKA: {s['name']}, sejak {at(s['opened_at'])}")
        left = await conn.fetchval("select count(*) from orders where business_id = $1 and status = 'open'", me)
        if left:
            out.append(f"   PESANAN BELUM DIBAYAR: {left}")
        for i in await rows(conn, "select name, sell_price from items where business_id = $1 and sell_price > 0 and sell_price < 500 order by name", me):
            out.append(f"   HARGA ANEH: {i['name']} Rp {i['sell_price']}")
        empty = await rows(conn, "select distinct i.name from recipe_lines r join items i on i.id = r.component_item_id "
                                 "where r.business_id = $1 and i.current_stock <= 0 order by 1", me)
        if empty:
            out.append(f"   BAHAN RESEP TANPA STOK (menunya tidak bisa dijual): {', '.join(i['name'] for i in empty)}")
        for s in await rows(conn, "select name, role, pin_hash from staff where business_id = $1 and is_active order by created_at", me):
            if any(verify_pin(p, s["pin_hash"]) for p in EXAMPLE_PINS):   # who, never which: this text goes into a chat
                out.append(f"   PIN CONTOH: {s['name']} ({s['role']}) masih memakai PIN contoh")
        on = await rows(conn, "select name from promos where business_id = $1 and is_active order by name", me)
        if on:
            out.append(f"   promo yang aktif: {', '.join(p['name'] for p in on)}")
    return "\n".join(out)


async def set_zone(conn, phone: str, zone: str) -> str:
    async with one_change(conn, "Jamnya tidak berubah.", "periksa"):
        cafe = await the_cafe(conn, phone, " for no key update")
        await conn.execute("update businesses set timezone = $2 where id = $1", cafe["id"], ZONES[zone])
    before = next((k for k, v in ZONES.items() if v == cafe["timezone"]), cafe["timezone"])
    return f"BERHASIL. Jam {cafe['name']}: tadinya {before}, sekarang {zone}. Balik lagi: perintah yang sama dengan {before}."


async def every_table_is_named(conn) -> None:
    found = {r["table_name"] for r in await conn.fetch(
        "select c.table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) "
        "where c.table_schema = 'public' and c.column_name = 'business_id' and t.table_type = 'BASE TABLE'")}
    unknown = found ^ ({name for name, _ in TAKE} | set(KEEP))
    if unknown:
        raise Gagal(f"database ini punya tabel yang belum dikenal alat ini ({', '.join(sorted(unknown))}). Tidak ada yang dihapus.")


async def counted(conn, me) -> dict[str, int]:
    return {name: await conn.fetchval(f"select count(*) from {name} where business_id = $1", me) for name, _ in TAKE}


async def others(conn, me) -> dict[str, tuple]:
    """One mark per table for all rows that must come out of this unchanged: every other cafe, and what stays of this one."""
    marks = {}
    for name in [name for name, _ in TAKE] + [name for name in KEEP if name not in BUSY] + ["businesses"]:
        mine = "id" if name == "businesses" else "business_id"
        row = "to_jsonb(t)" + (f" - case when t.{mine} = $1 then array['current_stock', 'updated_at'] else array[]::text[] end" if name == "items" else "")
        kept = f"where t.{mine} <> $1" if name not in KEEP + ["businesses"] else "where $1::uuid is not null"
        marks[name] = tuple(await conn.fetchrow(
            f"select count(*), coalesce(sum(('x' || substr(md5(({row})::text), 1, 15))::bit(60)::bigint), 0)::text from {name} t {kept}", me))
    return marks


async def empty_out(conn, phone: str, remove: bool, ask=input) -> str:
    await every_table_is_named(conn)
    cafe = await the_cafe(conn, phone)
    if is_demo(cafe):
        raise Gagal(f"{cafe['name']} adalah kafe contoh dan tidak boleh dikosongkan. Tidak ada yang dihapus. "
                    "Pakai nomor pemilik kafe yang asli, lihat di hasil 'periksa'.")
    me, count = cafe["id"], await counted(conn, cafe["id"])
    real = await conn.fetchval("select count(client_ref) from orders where business_id = $1", me)
    first, last, paid = await conn.fetchrow(
        "select min(sold_at), max(sold_at), "
        "(select coalesce(sum(amount), 0) from payments where business_id = $1) from orders where business_id = $1", me)
    out = [f"Kafe: {cafe['name']} (nomor pemilik {cafe['owner_phone']})", "", "Yang akan dihapus:"]
    out += [f"  {count[name]:>7,} {label}".replace(",", ".") for name, label in TAKE if label and count[name]]
    if not any(count.values()):
        out.append("  tidak ada, kafe ini sudah kosong")
    if count["orders"]:
        clock = ZoneInfo(cafe["timezone"])
        out.append(f"  penjualan itu dari {first.astimezone(clock):%d-%m-%Y} sampai {last.astimezone(clock):%d-%m-%Y}, dibayar Rp {rupiah(paid)}, {real} diketik di layar kasir")
    for table, what in (("customers", "pelanggan"), ("vouchers", "voucher")):
        names = await conn.fetch(f"select {'name' if table == 'customers' else 'code'} from {table} where business_id = $1 order by 1 limit 12", me)
        if names:
            out.append(f"  {what} itu: {', '.join(n[0] for n in names)}{' ...' if count[table] > 12 else ''}")
    stay = {t: await conn.fetchval(f"select count(*) from {t} where business_id = $1", me) for t in ("items", "recipe_lines", "staff", "suppliers", "promos")}
    out += ["", f"Yang tetap: {stay['items']} barang dan menu dengan harganya, {stay['recipe_lines']} baris resep, {stay['staff']} staf dengan PIN-nya, "
                f"{stay['suppliers']} supplier, {stay['promos']} promo, semua pengaturan, sambungan tablet dan printer, link meja.",
            "Jadi nol: semua angka stok, poin, buku, dan nomor pesanan (mulai lagi dari 001).",
            "Sesudahnya stok harus dihitung dan diisi, kalau tidak menunya tidak bisa dijual."]
    if real > REAL_SALES:
        raise Gagal("\n".join(out) + f"\n\nTIDAK DIHAPUS: {real} penjualan diketik di layar kasir. Kafe ini kelihatannya sudah jualan sungguhan.")
    this = {"id": str(me), "name": cafe["name"]}
    if not remove:
        COUNTED_FILE.parent.mkdir(parents=True, exist_ok=True)
        COUNTED_FILE.write_text(json.dumps(this), encoding="utf-8")
        return "\n".join(["BARU DIHITUNG, belum ada yang dihapus.", *out, "", "Untuk menghapus: perintah yang sama ditambah --hapus"])

    known = json.loads(COUNTED_FILE.read_text(encoding="utf-8")) if COUNTED_FILE.is_file() else None
    if known != this:
        raise Gagal(f"{cafe['name']} belum dihitung{', yang dihitung terakhir ' + known['name'] if known else ''}. Tidak ada yang dihapus. "
                    "Jalankan dulu perintah yang sama tanpa --hapus dan baca hasilnya.")
    proven = cadangan.last_proven()
    if proven is None or datetime.now() - proven > BACKUP_AGE:
        raise Gagal("belum ada cadangan yang terbukti baik dari satu jam terakhir. Jalankan scripts\\cadangan.cmd dulu, "
                    "tunggu BERHASIL, lalu ulangi. Tidak ada yang dihapus.")
    print("\n".join(out))
    if ask(f"\nKetik nama kafenya persis untuk menghapus ({cafe['name']}): ").strip() != cafe["name"]:
        raise Gagal("namanya tidak sama. Tidak ada yang dihapus.")

    async with one_change(conn, "Tidak ada yang dihapus.", f"kosongkan {phone}"):
        # A new sale, slip or stock row needs this row too, so nothing can be saved until this is done.
        await the_cafe(conn, phone, " for update")
        if await counted(conn, me) != count:
            raise Gagal("ada yang menyimpan sesuatu di kafe ini barusan. Tidak ada yang dihapus. Pastikan tidak ada yang memakai kasir, lalu ulangi.")
        before = await others(conn, me)
        for name, _ in TAKE:
            await conn.execute(f"delete from {name} where business_id = $1", me)
        await conn.execute("update items set current_stock = 0, updated_at = now() where business_id = $1", me)
        await conn.execute("set constraints all immediate")   # the books' own check, now and not at the end
        after = await others(conn, me)
        changed = [t for t in before if before[t] != after[t]]
        if changed or any((await counted(conn, me)).values()):
            raise Gagal(f"hasilnya tidak seperti seharusnya ({', '.join(changed) or 'masih ada sisa'}), jadi semuanya dibatalkan. Tidak ada yang dihapus.")
    return "\n".join([f"BERHASIL. {cafe['name']} kosong dan siap dipakai: {sum(count.values())} baris dihapus.",
                      "Semua kafe lain, menu, resep, staf, PIN, promo, sambungan tablet dan printer dicocokkan: tidak ada yang berubah.",
                      "Muat ulang layar kasir sekali. Lalu isi stok."])


async def run(args) -> str:
    try:
        conn = await connect()
    except (OSError, TimeoutError) as exc:
        raise Gagal(f"database tidak bisa dihubungi ({type(exc).__name__}). Cek internet, lalu ulangi.") from exc
    try:
        with cadangan.line_to("database"):
            if args.apa == "periksa":
                await conn.execute("begin read only")   # nothing to save, so it ends with the line
                return await look(conn)
            if args.apa == "zona":
                return await set_zone(conn, args.nomor, args.zona)
            return await empty_out(conn, args.nomor, args.hapus)
    finally:
        conn.terminate()


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    parser = argparse.ArgumentParser(description="Hari pindah ke versi baru.")
    what = parser.add_subparsers(dest="apa", required=True)
    what.add_parser("periksa")
    zone = what.add_parser("zona")
    zone.add_argument("nomor")
    zone.add_argument("zona", choices=ZONES, type=str.upper)
    wipe = what.add_parser("kosongkan")
    wipe.add_argument("nomor")
    wipe.add_argument("--hapus", action="store_true")
    args = parser.parse_args(argv)
    os.environ["ENVIRONMENT"] = "development"    # only so that the app's settings load on this laptop
    try:
        print("\n" + asyncio.run(run(args)))
        return 0
    except BelumPasti as exc:
        print(f"\nBELUM PASTI. {exc}")
        return 1
    except BaseException as exc:   # also Ctrl+C: every end is said, and never an address with a password in it
        print(f"\nGAGAL. {cadangan.reason(exc)}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
