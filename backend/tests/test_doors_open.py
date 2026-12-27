"""What gets through a door that is meant to be open (siap-aman): prices a till
sends, files an owner uploads, very large requests, and the settings the live
server must not start with. Every test here failed before its fix.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import base64
import io
import logging
import os
import re
import subprocess
import sys
import time
import uuid
import zipfile
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

import httpx
import openpyxl
import pytest
from sqlalchemy import text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import Settings, get_settings
from app.core.security import create_token, hash_pin
from app.main import app
from app.models import Business, Item, Modifier, ModifierGroup, Staff, Uom
from app.services.catalog import ensure_default_variant
from app.services.pricing import ensure_pricing_settings
from app.services.stock import open_item_stock
from app.services.stock_import import StockTemplateError, parse_stock_template
from app.services.units import ensure_standard_uoms

from tests.conftest import seed_books

DB_URL = os.getenv("INTEGRATION_DATABASE_URL")
D = Decimal


@pytest.fixture
async def factory():
    if not DB_URL:
        pytest.fail("INTEGRATION_DATABASE_URL unset — local Postgres is not configured (roadmap §2)")
    engine = create_async_engine(DB_URL, connect_args={"statement_cache_size": 0})
    yield async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    await engine.dispose()


@pytest.fixture
async def client():
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        yield c


async def _tenant(s, bid):
    await s.execute(text("select set_config('app.current_business_id', :b, true)"), {"b": str(bid)})


@pytest.fixture
async def two(factory):
    """Two cafés, each with its units; the first also sells coffee."""
    out = []
    for name in ("Kafe A", "Kafe B"):
        async with factory() as s:
            biz = Business(name=name, owner_phone=f"62844{uuid.uuid4().int % 10**8:08d}")
            s.add(biz)
            await s.commit()
            bid = biz.id
        async with factory() as s:
            await _tenant(s, bid)
            await seed_books(s, bid)
            await ensure_pricing_settings(s, bid)
            await ensure_standard_uoms(s, bid)
            sari = Staff(business_id=bid, name="Sari", role="staff", pin_hash=hash_pin("2345"))
            kopi = Item(business_id=bid, name="Kopi", unit="cup", current_stock=D(50), cost_price=D(8000), sell_price=D(20000))
            s.add_all([sari, kopi])
            await s.flush()
            await open_item_stock(s, kopi, unit_cost=kopi.cost_price)
            await ensure_default_variant(s, kopi)
            uom = (await s.execute(text("select id from uoms limit 1"))).scalar_one()
            await s.commit()
            out.append(SimpleNamespace(
                bid=bid, kopi=kopi.id, uom=uom,
                owner={"Authorization": "Bearer " + create_token(business_id=str(bid), scope="owner")},
                till={"Authorization": "Bearer " + create_token(business_id=str(bid), scope="pos", staff_id=str(sari.id))},
            ))
    yield out
    async with factory() as s:
        for c in out:
            await s.delete(await s.get(Business, c.bid))
        await s.commit()


# ── another café's things ────────────────────────────────────────────────────


async def test_an_item_cannot_be_measured_in_another_cafes_unit(client, two):
    a, b = two
    r = await client.post("/api/items", headers=a.owner, json={"name": "Gula", "unit": "kg", "uom_id": str(b.uom)})
    assert r.status_code == 404, r.text
    r = await client.patch(f"/api/items/{a.kopi}", headers=a.owner, json={"uom_id": str(b.uom)})
    assert r.status_code == 404
    assert (await client.patch(f"/api/items/{a.kopi}", headers=a.owner, json={"uom_id": str(a.uom)})).status_code == 200


async def test_a_guest_orders_whole_portions(client, two):
    """0.0001 of a coffee was an order of Rp 2 with a line of nothing."""
    a, _ = two
    menu = (await client.post("/auth/menu-link", headers=a.owner)).json()["menu_token"]
    for path in ("orders", "quote"):
        for q in (0.0001, 0.5):
            r = await client.post(f"/menu/{menu}/{path}", json={"lines": [{"item_id": str(a.kopi), "quantity": q}]})
            assert r.status_code == 422, (path, q, r.text)
    till = {"lines": [{"item_id": str(a.kopi), "quantity": 0.0001}], "order_type": "takeaway"}
    assert (await client.post("/pos/quote", headers=a.till, json=till)).status_code == 422


async def test_a_sign_that_cannot_be_kept_is_named_not_a_crash(client, two):
    a, _ = two
    menu = (await client.post("/auth/menu-link", headers=a.owner)).json()["menu_token"]
    line = {"item_id": str(a.kopi), "quantity": 1}
    for body in ({"lines": [line], "guest_name": "Bu\x00Sri"}, {"lines": [line], "note": "pedas\x00"}):
        r = await client.post(f"/menu/{menu}/orders", json=body)
        assert r.status_code == 422 and "tanda" in r.json()["detail"], r.text


# ── the price is the café's, not the tablet's ────────────────────────────────


async def test_a_till_cannot_sell_below_the_menu_price(client, two):
    """A discount asks for the manager's PIN. Sending a lower price did not."""
    a, _ = two
    line = {"item_id": str(a.kopi), "quantity": 1, "unit_price": 1}
    r = await client.post("/pos/orders", headers=a.till, json={"lines": [line], "payments": [{"method": "cash", "amount": 1}]})
    assert r.status_code == 409 or r.status_code == 422, r.text
    r = await client.post("/pos/orders", headers=a.till, json={"lines": [line], "payments": [{"method": "cash", "amount": 20000}]})
    assert r.status_code == 201, r.text
    assert D(str(r.json()["total"])) == 20000
    quote = await client.post("/pos/quote", headers=a.till, json={"lines": [line]})
    assert D(str(quote.json()["total"])) == 20000      # the screen and the sale agree
    sale = await client.post("/pos/sales", headers=a.till, json=line)
    assert D(str(sale.json()["total_price"])) == 20000


async def test_settings_that_would_break_the_cafe_are_refused(client, two):
    a, _ = two
    for bad in ({"timezone": "Mars/Olympus"}, {"timezone": "../../etc/passwd"}, {"language_preference": "xx"}):
        r = await client.patch("/api/business", headers=a.owner, json=bad)
        assert r.status_code == 422, bad
    assert (await client.patch("/api/business", headers=a.owner, json={"timezone": "Asia/Makassar"})).status_code == 200


# ── very large requests ──────────────────────────────────────────────────────


async def test_a_stranger_cannot_send_megabytes(client, two):
    a, _ = two
    big = "x" * 1_000_000
    for path in ("/auth/login-pin", "/menu/none/orders", "/api/receipts/scan", "/webhooks/gateway"):
        r = await client.post(path, json={"image_base64": big})
        assert r.status_code == 413, path
        assert r.json()["detail"].startswith("Kiriman terlalu besar")

    async def dribble():      # no Content-Length to read
        for _ in range(20):
            yield b"x" * 100_000

    assert (await client.post("/auth/login-pin", content=dribble())).status_code == 413
    # The owner's photo still goes through this door.
    r = await client.post("/api/receipts/scan", headers=a.owner, json={"image_base64": big, "mime_type": "image/jpeg"})
    assert r.status_code == 422 and "Foto" in r.json()["detail"]


async def test_only_a_photo_is_a_photo(client, two):
    a, _ = two
    for raw in (b"<html><script>alert(1)</script>" * 20, b"MZ" + b"\0" * 400, b"%PDF-1.7" + b"\0" * 400):
        r = await client.post("/api/receipts/scan", headers=a.owner,
                              json={"image_base64": base64.b64encode(raw).decode(), "mime_type": "image/jpeg"})
        assert r.status_code == 422 and "Foto" in r.json()["detail"]


# ── spreadsheets ─────────────────────────────────────────────────────────────


def _book(cells: dict[str, object]) -> bytes:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Barang"
    for ref, value in {"A1": "nama", "B1": "jumlah", **cells}.items():
        ws[ref] = value
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def _stuffed(megabytes: int) -> bytes:
    """A small file that becomes a very large one."""
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(_book({"A2": "Gula", "B2": 1}))) as src, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            data = src.read(info)
            if info.filename.endswith("sheet1.xml"):
                data = data.replace(b"</worksheet>", b" " * megabytes * 1024 * 1024 + b"</worksheet>")
            dst.writestr(info.filename, data)
    return out.getvalue()


# Reading these without the guard takes all the memory there is (33 GB, once), so
# they are read in a process that cannot have more than 1 GB.
_SMALL_READER = '''
import ctypes, os, sys
if os.name == "nt":
    k = ctypes.WinDLL("kernel32")
    k.CreateJobObjectW.restype = k.GetCurrentProcess.restype = ctypes.c_void_p
    limits = (ctypes.c_uint64 * 18)()          # JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    limits[2], limits[14] = 0x100, 1 << 30     # per process: 1 GB
    job = ctypes.c_void_p(k.CreateJobObjectW(None, None))
    assert k.SetInformationJobObject(job, 9, limits, ctypes.sizeof(limits))
    assert k.AssignProcessToJobObject(job, ctypes.c_void_p(k.GetCurrentProcess()))
else:
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
from app.services import catalog_import, stock_import
data = open(sys.argv[1], "rb").read()
for parse in (stock_import.parse_stock_template, catalog_import.parse_catalog_workbook):
    try:
        parse(data)
        print("READ")
    except stock_import.StockTemplateTooBig as exc:
        print("REFUSED", exc.id)
'''


@pytest.mark.parametrize("make, says", [
    pytest.param(lambda: _stuffed(60), "Isi berkas terlalu besar", id="unpacks-to-60-MB"),
    pytest.param(lambda: _book({"A2": "Gula", "B2": 1, "XFD1048576": 1}), "sampai kolom XFD", id="far-corner"),
    pytest.param(lambda: _book({"A2": "Gula", "B2": 1, "A1048576": " "}), "di bawah baris 20.000", id="far-down"),
    pytest.param(lambda: _book({"A2": "Gula", "B2": 1, "XFD2": 1}), "sampai kolom XFD", id="far-right"),
    pytest.param(lambda: _book({"A2": "Gula", "B2": 1, "GR4000": 1}), "Pecah jadi beberapa berkas", id="many-cells"),
])
def test_a_small_file_that_unfolds_into_a_huge_one_is_refused(tmp_path, make, says):
    data = make()
    assert len(data) < 5 * 1024 * 1024
    book = tmp_path / "besar.xlsx"
    book.write_bytes(data)
    done = subprocess.run(
        [sys.executable, "-c", _SMALL_READER, str(book)], cwd=Path(__file__).resolve().parents[1],
        env={**os.environ, "OPENBLAS_NUM_THREADS": "1", "PYTHONIOENCODING": "utf-8"},
        capture_output=True, encoding="utf-8", timeout=60,
    )
    lines = done.stdout.splitlines()
    assert len(lines) == 2 and all(x.startswith("REFUSED") and says in x for x in lines), done.stdout + done.stderr[-800:]


def test_an_ordinary_sheet_with_a_little_empty_space_is_read():
    """The limit is for strays a thousand pages away, not for a blank line or two."""
    rows, _ = parse_stock_template(_book({"A2": "Gula", "B2": 1, "A300": "Kopi", "B300": 2, "Z1": " "}))
    assert [r["name"] for r in rows] == ["Gula", "Kopi"]


async def test_the_server_answers_while_two_files_are_read(client, two, monkeypatch):
    """One at a time, and beside the server's own work: two uploads at once used
    to double the memory and stop every till until both were read."""
    from app.services import catalog_import

    inside, most = 0, 0

    def slow(data, *, lang="id"):
        nonlocal inside, most
        inside += 1
        most = max(most, inside)
        time.sleep(0.6)
        inside -= 1
        raise StockTemplateError("no_rows: x")

    monkeypatch.setattr(catalog_import, "parse_catalog_workbook", slow)
    a, _ = two
    uploads = [asyncio.create_task(client.post("/api/catalog-import", headers=a.owner, content=b"x")) for _ in range(2)]
    await asyncio.sleep(0.2)
    began = time.perf_counter()
    assert (await client.get("/health")).status_code == 200
    waited = time.perf_counter() - began
    assert [r.status_code for r in await asyncio.gather(*uploads)] == [422, 422]
    assert waited < 0.4 and most == 1


async def test_whatsapp_says_what_is_wrong_with_a_stray_cell(monkeypatch):
    from types import SimpleNamespace

    from app.whatsapp import client as wa, processor

    async def fetch(_id):
        return _book({"A2": "Gula", "B2": 1, "XFD2": 1}), "application/vnd.ms-excel"

    monkeypatch.setattr(wa, "download_media", fetch)
    cafe = SimpleNamespace(id=uuid.uuid4(), language_preference="id")
    _, reply = await processor._handle_document(cafe, {"document": {"id": "x", "filename": "stok.xlsx"}})
    assert "sampai kolom XFD" in reply and "Hapus semua kolom" in reply


def test_files_from_strangers_do_not_pile_up_in_memory():
    from app.whatsapp import client as wa

    wa._gateway_media.clear()
    try:
        for n in range(20):
            wa.stash_media(f"m{n}", bytes(15 * 1024 * 1024), "image/jpeg")
        assert sum(len(data) for data, _ in wa._gateway_media.values()) <= 48 * 1024 * 1024
        assert "m19" in wa._gateway_media
    finally:
        wa._gateway_media.clear()


async def test_a_deeply_nested_request_is_refused_not_a_crash(client):
    r = await client.post("/auth/login-pin", content=b"[" * 200_000, headers={"content-type": "application/json"})
    assert r.status_code in (400, 422)


async def test_a_huge_spreadsheet_is_named_as_such(client, two):
    a, _ = two
    r = await client.post("/api/catalog-import", headers=a.owner, content=_stuffed(60))
    assert r.status_code == 422 and "terlalu besar" in r.json()["detail"]


async def test_numbers_that_are_not_numbers_are_named_with_their_row(client, two):
    a, _ = two
    for word in ("Infinity", "sNaN", "1e40"):
        r = await client.post("/api/catalog-import", headers=a.owner, content=_book({"A2": "Gula", "B2": word}))
        assert r.status_code == 422 and "baris 2" in r.json()["detail"], (word, r.text)


# ── the live server's own settings ───────────────────────────────────────────


def test_000000_is_dead_as_soon_as_the_database_is_not_on_this_machine():
    """ENVIRONMENT forgotten on live means "development". That alone must not
    open every café to 000000."""
    from app.api.auth import is_dev_bypass_code

    live = Settings(_env_file=None, database_url="postgresql+asyncpg://app:pw@db.example.org:5432/postgres")
    assert live.environment == "development"
    assert is_dev_bypass_code("000000", live) is False


async def test_an_unsigned_webhook_is_refused_when_the_database_is_not_local(client, monkeypatch):
    import app.whatsapp.webhook as webhook

    live = Settings(_env_file=None, database_url="postgresql+asyncpg://app:pw@db.example.org:5432/postgres")
    monkeypatch.setattr(webhook, "get_settings", lambda: live)
    assert (await client.post("/webhooks/whatsapp", json={"entry": []})).status_code == 500
    r = await client.get("/webhooks/whatsapp", params={"hub.mode": "subscribe", "hub.verify_token": "placeholder", "hub.challenge": "42"})
    assert r.status_code == 403


def test_the_live_server_does_not_start_with_a_known_secret():
    from app.core.live_check import refuse_unsafe_live, unsafe

    good = {"environment": "production", "jwt_secret": "k" * 48, "frontend_origin": "https://kafe.example",
            "database_url": "postgresql+asyncpg://app_role:pw@db.example.org:5432/postgres"}
    assert unsafe(Settings(_env_file=None, **good)) == []
    assert unsafe(Settings(_env_file=None, **{**good, "jwt_secret": "q7Xw2LmZ9tRb4KcV"})) == []   # short but random: the installed printers hang on it
    for bad in ({"jwt_secret": "dev-secret-do-not-use-in-production"}, {"jwt_secret": "CHANGE_ME_LONG_RANDOM_STRING"},
                {"jwt_secret": "pendek"}, {"frontend_origin": "*"}):
        settings = Settings(_env_file=None, **{**good, **bad})
        with pytest.raises(RuntimeError) as excinfo:
            refuse_unsafe_live(settings)
        assert "pendek" not in str(excinfo.value)      # names the setting, never its value
    # A laptop with the defaults keeps starting.
    refuse_unsafe_live(Settings(_env_file=None))
    # Off this machine with ENVIRONMENT forgotten is the same as live.
    assert unsafe(Settings(_env_file=None, **{k: v for k, v in good.items() if k != "environment"}))


async def test_answers_carry_the_headers_a_browser_needs(client):
    r = await client.get("/health")
    assert r.headers["X-Content-Type-Options"] == "nosniff"
    assert r.headers["X-Frame-Options"] == "DENY"
    assert r.headers["Referrer-Policy"] == "no-referrer"
    assert r.headers["Cache-Control"] == "no-store"


def test_the_access_log_does_not_keep_the_keys():
    from app.core.live_check import KeepKeysOut

    record = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                               ("1.2.3.4", "GET", "/menu/eyJhbGciOi.eyJidXNpbmVz.s1gn_ature/orders/7?key=abcDEF123&x=1", "1.1", 200), None)
    KeepKeysOut().filter(record)
    line = record.getMessage()
    assert "eyJ" not in line and "abcDEF123" not in line
    assert "/orders/7" in line and "x=1" in line


def test_a_dead_database_is_no_lesson_in_our_setup(monkeypatch):
    import app.core.db_errors as db_errors

    live = Settings(_env_file=None, environment="production")
    monkeypatch.setattr(db_errors, "get_settings", lambda: live)
    said = db_errors.db_unavailable()
    assert "python" not in said and "DATABASE_URL" not in said and "tidak dapat dihubungi" in said


@pytest.mark.parametrize("setting, value, says", [
    ("frontend_origin", "", "FRONTEND_ORIGIN is empty"),
    ("frontend_origin", "https://kafe.example/", "FRONTEND_ORIGIN has a '/' at the end"),
    ("frontend_origin", "https://kafe.example,https://two.example", "FRONTEND_ORIGIN is not one plain"),
    ("frontend_origin", "kafe.example", "FRONTEND_ORIGIN is not one plain"),
    ("environment", "Production", "write exactly: production"),
    ("environment", "production ", "write exactly: production"),
])
def test_a_setting_that_is_almost_right_is_named_with_what_to_write(setting, value, says):
    """Each of these started a server that looked healthy and that no website could reach."""
    from app.core.live_check import refuse_unsafe_live

    good = {"environment": "production", "jwt_secret": "k" * 48, "frontend_origin": "https://kafe.example",
            "database_url": "postgresql+asyncpg://app_role:pw@db.example.org:5432/postgres"}
    refuse_unsafe_live(Settings(_env_file=None, **good))
    with pytest.raises(RuntimeError, match=re.escape(says)):
        refuse_unsafe_live(Settings(_env_file=None, **{**good, setting: value}))


async def test_the_live_server_does_not_start_with_a_role_that_sees_every_cafe(factory, monkeypatch):
    import app.core.db as db
    from app.core.live_check import refuse_role_without_row_security

    live = Settings(_env_file=None, environment="production")
    await refuse_role_without_row_security(live)                 # app_role, as it should be
    engine = create_async_engine(get_settings().migration_database_url, connect_args={"statement_cache_size": 0})
    monkeypatch.setattr(db, "plain_session", async_sessionmaker(engine, class_=AsyncSession))
    try:
        with pytest.raises(RuntimeError, match="skips row security"):
            await refuse_role_without_row_security(live)
    finally:
        await engine.dispose()


async def test_the_till_is_not_quoted_another_dishs_option(client, factory, two):
    a, _ = two
    async with factory() as s:
        await _tenant(s, a.bid)
        teh = Item(business_id=a.bid, name="Teh", unit="cup", current_stock=D(5), cost_price=D(1000), sell_price=D(9000))
        s.add(teh)
        await s.flush()
        await ensure_default_variant(s, teh)
        extra = []
        for item in (a.kopi, teh.id):
            group = ModifierGroup(business_id=a.bid, item_id=item, name="Tambahan")
            s.add(group)
            await s.flush()
            extra.append(Modifier(business_id=a.bid, group_id=group.id, name="Susu", price_delta=D(3000)))
        s.add_all(extra)
        await s.flush()
        own, foreign = (str(m.id) for m in extra)
        await s.commit()

    async def quote(*ids):
        line = {"item_id": str(a.kopi), "quantity": 1, "modifier_ids": ids}
        return await client.post("/pos/quote", headers=a.till, json={"lines": [line]})

    assert D(str((await quote(own)).json()["total"])) == D(str((await quote(own, own)).json()["total"])) == 23000
    for wrong in (foreign, str(uuid.uuid4())):
        r = await quote(own, wrong)
        assert r.status_code == 422 and "Pilihan tambahan" in r.json()["detail"], r.text

    # An option or a whole group that was switched off has no price either.
    for model, key in ((Modifier, extra[0].id), (ModifierGroup, extra[0].group_id)):
        for on in (False, True):
            async with factory() as s:
                await _tenant(s, a.bid)
                await s.execute(update(model).where(model.id == key).values(is_active=on))
                await s.commit()
            assert (await quote(own)).status_code == (200 if on else 422)
