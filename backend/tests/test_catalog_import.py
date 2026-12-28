"""M4-T6 — bulk catalogue import: validate before writing, report row-level
errors, all or nothing.

Done-when (roadmap): a 200-row template with deliberate errors in 5 rows imports
nothing and names all 5.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import io
import os
import re
import uuid
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import httpx
import pandas as pd
import pytest
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.security import create_token
from app.main import app
from app.models import Business, Item, ItemVariant, Modifier, ModifierGroup, RecipeLine, StockMovement, Uom, UomConversion
from app.services.catalog_import import (
    CatalogImportInvalid,
    import_catalog,
    load_existing,
    parse_catalog_workbook,
    validate_catalog_workbook,
)
from app.ai.tools import _match_items
from app.services.invoice_draft import match_item
from app.services.stock_import import StockTemplateError, apply_stock_template
from app.services.units import ensure_standard_uoms
from app.whatsapp import processor

from tests.conftest import seed_books

DB_URL = os.getenv("INTEGRATION_DATABASE_URL")


def _workbook(sheets: dict[str, pd.DataFrame]) -> bytes:
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as xw:
        for name, df in sheets.items():
            df.to_excel(xw, index=False, sheet_name=name)
    return buf.getvalue()


def _two_hundred_rows(broken: bool) -> tuple[bytes, list[tuple[str, int]]]:
    """120 items + 30 variants + 20 modifiers + 5 units + 5 conversions + 20 recipe lines = 200.
    With `broken`, five rows (one per kind of mistake) are wrong; returns their (sheet, row)."""
    items = pd.DataFrame({
        "Nama Barang": [f"Produk {i:03d}" for i in range(1, 119)] + ["Bahan A", "Bahan B"],
        "Jumlah": [10] * 118 + [5, 8],
        "Satuan": ["pcs"] * 118 + ["kg", "liter"],
        "Harga Modal": [5000] * 118 + [100000, 17000],
        "Harga Jual": [12000] * 118 + [0, 0],
        "Batas Minimum": [2] * 120,
    })
    variants = pd.DataFrame({
        "Barang": [f"Produk {i:03d}" for i in range(1, 31)],
        "Varian": ["Large"] * 30,
        "Harga Jual": [15000] * 30,
        "Harga Modal": [6000] * 30,
    })
    modifiers = pd.DataFrame({
        "Barang": [f"Produk {i:03d}" for i in range(1, 11) for _ in range(2)],
        "Kelompok": ["Gula"] * 20,
        "Jenis": ["single"] * 20,
        "Wajib": ["ya"] * 20,
        "Pilihan": ["Normal", "Sedikit"] * 10,
        "Tambahan Harga": [0] * 20,
        "Default": ["ya", ""] * 10,
    })
    uoms = pd.DataFrame({"Kode": [f"u{i}" for i in range(1, 6)], "Nama": [f"unit {i}" for i in range(1, 6)]})
    conversions = pd.DataFrame({"Dari": [f"u{i}" for i in range(1, 6)], "Ke": ["g"] * 5, "Faktor": [10, 20, 30, 40, 50]})
    recipes = pd.DataFrame({
        "Barang": [f"Produk {i:03d}" for i in range(1, 21)],
        "Varian": [""] * 20,
        "Bahan": ["Bahan A"] * 20,
        "Jumlah": [10] * 20,
        "Satuan": ["g"] * 20,
    })
    bad: list[tuple[str, int]] = []
    if broken:
        items.loc[49, "Jumlah"] = -3                        # Barang row 51: negative stock
        variants.loc[4, "Barang"] = "Tidak Ada"             # Varian row 6: unknown item
        modifiers.loc[7, "Jenis"] = "triple"                # Pilihan row 9: unknown selection kind
        conversions.loc[2, "Faktor"] = 0                    # Konversi row 4: zero factor
        recipes.loc[12, "Bahan"] = "Susu Kambing"           # Resep row 14: unknown component
        bad = [("Barang", 51), ("Varian", 6), ("Pilihan", 9), ("Konversi", 4), ("Resep", 14)]
    data = _workbook({"Barang": items, "Varian": variants, "Pilihan": modifiers, "Satuan": uoms,
                      "Konversi": conversions, "Resep": recipes})
    return data, bad


def test_parse_counts_two_hundred_rows():
    data, _ = _two_hundred_rows(broken=False)
    wb = parse_catalog_workbook(data)
    assert wb.row_count() == 200
    assert (len(wb.items), len(wb.variants), len(wb.modifiers), len(wb.uoms), len(wb.conversions), len(wb.recipes)) == (120, 30, 20, 5, 5, 20)


def test_single_sheet_legacy_template_still_parses():
    data = _workbook({"Stok": pd.DataFrame({"Nama Barang": ["Gula"], "Jumlah": [5], "Satuan": ["kg"]})})
    wb = parse_catalog_workbook(data)
    assert [r["name"] for r in wb.items] == ["Gula"] and wb.row_count() == 1


def test_unknown_sheets_only_is_a_structural_error():
    data = _workbook({"Apa": pd.DataFrame({"x": [1]}), "Ini": pd.DataFrame({"y": [2]})})
    with pytest.raises(StockTemplateError):
        parse_catalog_workbook(data)


@pytest.fixture
async def engine():
    if not DB_URL:
        pytest.fail("INTEGRATION_DATABASE_URL unset — local Postgres is not configured (roadmap §2)")
    engine = create_async_engine(DB_URL, connect_args={"statement_cache_size": 0})
    yield engine
    await engine.dispose()


@pytest.fixture
def session_factory(engine):
    return async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


async def _set_tenant(session, business_id):
    await session.execute(
        text("select set_config('app.current_business_id', :bid, true)"), {"bid": str(business_id)}
    )


@pytest.fixture
async def empty_shop(session_factory):
    async with session_factory() as s:
        biz = Business(name="Import Test", owner_phone=f"62988{uuid.uuid4().hex[:9]}")
        s.add(biz)
        await s.commit()
        bid = biz.id
    async with session_factory() as s:
        await _set_tenant(s, bid)
        await seed_books(s, bid)
        await ensure_standard_uoms(s, bid)
        await s.commit()
    yield bid
    async with session_factory() as s:
        row = await s.get(Business, bid)
        if row:
            await s.delete(row)
        await s.commit()


async def _counts(s) -> tuple[int, ...]:
    out = []
    for model in (Item, ItemVariant, ModifierGroup, Modifier, Uom, UomConversion, RecipeLine, StockMovement):
        out.append((await s.execute(select(func.count(model.id)))).scalar_one())
    return tuple(out)


async def test_five_bad_rows_import_nothing_and_are_all_named(session_factory, empty_shop):
    bid = empty_shop
    data, bad = _two_hundred_rows(broken=True)
    async with session_factory() as s:
        await _set_tenant(s, bid)
        before = await _counts(s)
        assert before[:4] == (0, 0, 0, 0)  # nothing but the 16 standard units and 4 conversions
        biz = await s.get(Business, bid)
        with pytest.raises(CatalogImportInvalid) as exc:
            await import_catalog(s, biz, data)
        await s.rollback()
    errors = exc.value.errors
    assert len(errors) == 5
    for sheet, row in bad:
        assert any(f"Sheet '{sheet}' baris {row}:" in e for e in errors), (sheet, row, errors)
    assert any("Produk 050" in e and "nol atau lebih" in e for e in errors)
    assert any("Tidak Ada" in e and "tidak dikenal" in e for e in errors)
    assert any("triple" in e for e in errors)
    assert any("faktor" in e.lower() and "u3" in e for e in errors)
    assert any("Susu Kambing" in e for e in errors)
    async with session_factory() as s:
        await _set_tenant(s, bid)
        assert await _counts(s) == before  # nothing written, not even the 195 good rows


async def test_the_owner_is_told_how_many_problems_in_how_many_rows(session_factory, empty_shop):
    """One row can be wrong in two places: five problems in three rows is not
    "five bad rows"."""
    items = pd.DataFrame({
        "Nama Barang": ["Contoh Satu", "Contoh Baik", "Contoh Dua"],
        "Jumlah": [-1, 5, -2], "Satuan": ["pcs"] * 3,
        "Harga Modal": [-1, 1000, 1000], "Harga Jual": [2000, 2000, -5], "Batas Minimum": [0] * 3,
    })
    recipes = pd.DataFrame({"Barang": ["Contoh Tiga"], "Varian": [""], "Bahan": ["Contoh Baik"], "Jumlah": [1], "Satuan": ["pcs"]})
    from app.core.db import engine as app_engine

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        r = await client.post(
            "/api/catalog-import", content=_workbook({"Barang": items, "Resep": recipes}),
            headers={"Authorization": f"Bearer {create_token(business_id=str(empty_shop), scope='owner')}"},
        )
    await app_engine.dispose()
    assert r.status_code == 422
    said = r.json()["detail"]
    assert said.startswith("Impor dibatalkan — 5 masalah di 3 baris, tidak ada yang disimpan. "), said
    assert said.count(" | ") == 4


async def test_clean_two_hundred_rows_import_everything(session_factory, empty_shop):
    bid = empty_shop
    data, _ = _two_hundred_rows(broken=False)
    async with session_factory() as s:
        await _set_tenant(s, bid)
        biz = await s.get(Business, bid)
        result = await import_catalog(s, biz, data)
        await s.commit()
    assert result["saved"] and result["rows"] == 200
    assert (result["items_created"], result["variants"], result["modifier_groups"], result["modifiers"],
            result["uoms"], result["conversions"], result["recipe_lines"]) == (120, 30, 10, 20, 5, 5, 20)
    async with session_factory() as s:
        await _set_tenant(s, bid)
        items, variants, groups, mods, uoms, convs, recipes, moves = await _counts(s)
        assert items == 120 and moves == 120                       # every item got its opening ledger row
        assert variants == 120 + 30                                # a default for each + 30 Large
        assert (groups, mods) == (10, 20)
        assert uoms == 16 + 5 and convs == 4 + 5 * 2               # custom conversions get their reverse
        assert recipes == 20
        p1 = (await s.execute(select(Item).where(Item.name == "Produk 001"))).scalar_one()
        assert p1.uom_id is not None                               # 'pcs' linked to the standard unit
        large = (await s.execute(select(ItemVariant).where(ItemVariant.item_id == p1.id, ItemVariant.name == "Large"))).scalar_one()
        assert large.sell_price == Decimal("15000.00") and large.is_default is False
        gula = (await s.execute(select(ModifierGroup).where(ModifierGroup.item_id == p1.id))).scalar_one()
        assert gula.selection == "single" and gula.is_required and gula.min_select == 1
        default_mod = (await s.execute(select(Modifier).where(Modifier.group_id == gula.id, Modifier.is_default.is_(True)))).scalar_one()
        assert default_mod.name == "Normal"
        line = (await s.execute(select(RecipeLine).join(ItemVariant, ItemVariant.id == RecipeLine.variant_id).where(ItemVariant.item_id == p1.id))).scalar_one()
        assert line.quantity == Decimal("10.000") and line.uom_id is not None

    # Re-importing the same workbook is an update, not a duplicate.
    async with session_factory() as s:
        await _set_tenant(s, bid)
        biz = await s.get(Business, bid)
        result = await import_catalog(s, biz, data)
        await s.commit()
    assert result["items_created"] == 0 and result["items_updated"] == 120
    async with session_factory() as s:
        await _set_tenant(s, bid)
        items, variants, groups, mods, uoms, convs, recipes, _ = await _counts(s)
        assert (items, variants, groups, mods, uoms, convs, recipes) == (120, 150, 10, 20, 21, 14, 20)


async def test_the_default_variants_prices_are_the_items_prices(session_factory, empty_shop):
    """Both sheets name prices: the Barang sheet's go on the variant that is the
    default, the Varian sheet's win, and a new default takes over."""
    bid = empty_shop

    async def bring(items, variants):
        async with session_factory() as s:
            await _set_tenant(s, bid)
            await import_catalog(s, await s.get(Business, bid), _workbook({
                "Barang": pd.DataFrame([dict(zip(("Nama Barang", "Jumlah", "Satuan", "Harga Modal", "Harga Jual"), i)) for i in items]),
                "Varian": pd.DataFrame([dict(zip(("Barang", "Varian", "Harga Jual", "Harga Modal", "Utama"), v)) for v in variants])}))
            await s.commit()
        async with session_factory() as s:
            await _set_tenant(s, bid)
            found = {}
            for i in (await s.execute(select(Item))).scalars():
                kinds = (await s.execute(select(ItemVariant).where(ItemVariant.item_id == i.id))).scalars()
                found[i.name] = ((int(i.sell_price), int(i.cost_price)),
                                 {v.name: (int(v.sell_price), int(v.cost_price), v.is_default) for v in kinds})
            return found

    first = await bring([("Kopi", 5, "cup", 4000, 10000), ("Teh", 5, "cup", 2000, 8000)], [("Kopi", "Besar", 15000, 6000, "ya")])
    assert first == {"Kopi": ((15000, 6000), {"Standar": (10000, 4000, False), "Besar": (15000, 6000, True)}),
                     "Teh": ((8000, 2000), {"Standar": (8000, 2000, True)})}
    second = await bring([("Kopi", 5, "cup", 4500, 11000), ("Teh", 5, "cup", 2500, 9000)],
                         [("Teh", "Standar", 9500, "", ""), ("Teh", "Panas", "", 1000, ""), ("Kopi", "Standar", "", "", "ya")])
    assert second == {"Kopi": ((10000, 4000), {"Standar": (10000, 4000, True), "Besar": (11000, 4500, False)}),
                      "Teh": ((9500, 2500), {"Standar": (9500, 2500, True), "Panas": (9500, 1000, False)})}


async def test_a_name_with_a_sign_in_it_is_only_that_name(session_factory, empty_shop):
    """% and _ stand for "anything" in the database's search, and a \\ at the end broke it."""
    bid = empty_shop
    odd = ["Susu 100%", "gula_aren", "gula aren", "Kopi\\", "Teh \\n", "%", "_"]
    for quantity in (10, 20):
        rows = [{"name": n, "quantity": Decimal(quantity + k), "unit": "pcs", "cost_price": Decimal(0), "sell_price": Decimal(0),
                 "reorder_threshold": Decimal(0)} for k, n in enumerate(odd)]
        async with session_factory() as s:
            await _set_tenant(s, bid)
            result = await apply_stock_template(s, await s.get(Business, bid), rows)
            await s.commit()
        assert result["items_created" if quantity == 10 else "items_updated"] == odd
    async with session_factory() as s:
        await _set_tenant(s, bid)
        assert {i.name: int(i.current_stock) for i in (await s.execute(select(Item))).scalars()} == {n: 20 + k for k, n in enumerate(odd)}
        # The two that look for a part of a name: a photo of a nota, and "stok % jadi 5".
        for name in odd:
            assert (await match_item(s, name))[0].name == name, name
            assert all(name.lower() in i.name.lower() for i in await _match_items(s, name)), name
        assert [(await match_item(s, n))[0].name for n in ("%aren", "Kop_")] == ["%", "_"]


async def test_validation_sees_what_already_exists(session_factory, empty_shop):
    """A variant sheet may reference an item that exists only in the database."""
    bid = empty_shop
    async with session_factory() as s:
        await _set_tenant(s, bid)
        s.add(Item(business_id=bid, name="Kopi Lama", unit="cup", sell_price=Decimal(20000)))
        await s.commit()
    data = _workbook({"Varian": pd.DataFrame({"Barang": ["Kopi Lama", "Kopi Baru"], "Varian": ["Large", "Large"], "Harga Jual": [25000, 1]})})
    async with session_factory() as s:
        await _set_tenant(s, bid)
        wb = parse_catalog_workbook(data)
        errors = validate_catalog_workbook(wb, await load_existing(s))
    assert len(errors) == 1 and "Kopi Baru" in errors[0] and "baris 3" in errors[0]


# ── numbers typed as text (owner's list, item 6) ─────────────────────────────

async def _import_over_http(bid, sheets, **params):
    from app.core.db import engine as app_engine

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        r = await client.post("/api/catalog-import", content=_workbook(sheets), params=params,
                              headers={"Authorization": f"Bearer {create_token(business_id=str(bid), scope='owner')}"})
    await app_engine.dispose()
    return r


async def test_prices_typed_as_text_arrive_as_they_were_meant(session_factory, empty_shop):
    r = await _import_over_http(empty_shop, {
        "Barang": pd.DataFrame({
            "Nama Barang": ["Kopi", "Susu"], "Jumlah": ["2,5", "10"], "Satuan": ["kg", "liter"],
            "Harga Modal": ["Rp 145.000", "17,000"], "Harga Jual": ["12.500", "12.500,50"], "Batas Minimum": ["0,5", "2"],
        }),
        "Varian": pd.DataFrame({"Barang": ["Kopi"], "Varian": ["Besar"], "Harga Jual": ["15.000"], "Harga Modal": ["6,500"]}),
        "Pilihan": pd.DataFrame({"Barang": ["Kopi"], "Kelompok": ["Gula"], "Pilihan": ["Ekstra"], "Tambahan Harga": ["2.500"]}),
        "Resep": pd.DataFrame({"Barang": ["Kopi"], "Varian": ["Besar"], "Bahan": ["Susu"], "Jumlah": ["0,15"], "Satuan": ["liter"]}),
    })
    assert r.status_code == 200, r.text
    assert r.json()["warnings"] == []
    async with session_factory() as s:
        await _set_tenant(s, empty_shop)
        kopi = (await s.execute(select(Item).where(Item.name == "Kopi"))).scalar_one()
        susu = (await s.execute(select(Item).where(Item.name == "Susu"))).scalar_one()
        assert (kopi.cost_price, kopi.sell_price, kopi.current_stock, kopi.reorder_threshold) == (Decimal(145000), Decimal(12500), Decimal("2.5"), Decimal("0.5"))
        assert (susu.cost_price, susu.sell_price) == (Decimal(17000), Decimal("12500.50"))
        besar = (await s.execute(select(ItemVariant).where(ItemVariant.name == "Besar"))).scalar_one()
        assert (besar.sell_price, besar.cost_price) == (Decimal(15000), Decimal(6500))
        assert (await s.execute(select(Modifier.price_delta))).scalar_one() == Decimal(2500)
        assert (await s.execute(select(RecipeLine.quantity))).scalar_one() == Decimal("0.15")


async def test_an_unclear_number_stops_the_import_and_says_what_to_write(session_factory, empty_shop):
    r = await _import_over_http(empty_shop, {
        "Barang": pd.DataFrame({"Nama Barang": ["Kopi", "Susu"], "Jumlah": ["1.500", 3], "Satuan": ["g", "pcs"],
                                "Harga Modal": [100, 9000], "Harga Jual": [0, "12rb"]}),
        "Konversi": pd.DataFrame({"Dari": ["kg"], "Ke": ["g"], "Faktor": ["1.000"]}),
    })
    assert r.status_code == 422
    said = r.json()["detail"]
    assert "3 masalah di 3 baris" in said
    assert "'1.500' bisa 1500 atau 1,5" in said and "'12rb'" in said and "'1.000' bisa 1000 atau 1" in said
    async with session_factory() as s:
        await _set_tenant(s, empty_shop)
        assert (await s.execute(select(func.count(Item.id)))).scalar_one() == 0


async def test_a_price_that_lost_its_thousands_in_excel_is_told(session_factory, empty_shop):
    r = await _import_over_http(empty_shop, {
        "Barang": pd.DataFrame({"Nama Barang": ["Kopi"], "Jumlah": [3], "Satuan": ["pcs"], "Harga Modal": [5000], "Harga Jual": [12.5]}),
        "Varian": pd.DataFrame({"Barang": ["Kopi"], "Varian": ["Besar"], "Harga Jual": [15]}),
    })
    assert r.status_code == 200
    eats, *told = r.json()["warnings"]
    assert eats == EATS
    assert len(told) == 2 and "Kopi" in told[0] and "12,5" in told[0] and "Besar" in told[1]


# ── a count that lost its thousands inside Excel ─────────────────────────────

EATS = "Excel ini mengubah 2.000 jadi 2. Cek juga jumlah yang bulat."
LOST = {"Nama Barang": ["Susu", "Gula", "Sedotan"], "Jumlah": [1.5, 2, 2.25], "Satuan": ["ml", "g", "pcs"],
        "Harga Modal": [20, 17, 100], "Batas Minimum": [500, 1.25, 0]}
REAL = {"Nama Barang": ["Kopi", "Sirup", "Teh", "Kemasan", "Garam", "Vanila", "Roti", "Air"],
        "Jumlah": [0.5, 1.5, 750, 24, 0.5, 80, 0.5, 2.5], "Satuan": ["kg", "liter", "g", "pcs", "g", "ml", "pcs", "galon"],
        "Harga Modal": [145000, 17000, 90, 500, 10, 900, 9000, 20000], "Batas Minimum": [0.25, 1.5, 100, 12, 0, 60, 0, 1]}


async def _import_over_whatsapp(session_factory, bid, sheet):
    async with session_factory() as s:
        biz = await s.get(Business, bid)
    with (patch("app.whatsapp.client.download_media", new=AsyncMock(return_value=(_workbook({"Stok": pd.DataFrame(sheet)}), "x"))),
          patch("app.ai.composer.compose_reply", new=AsyncMock(return_value="Sip"))):
        return (await processor._handle_document(biz, {"document": {"id": "m", "filename": "stok.xlsx"}}))[1]


async def test_a_count_that_lost_its_thousands_in_excel_is_told(session_factory, empty_shop):
    """An English Excel turns a typed 1.500 into 1.5 and 2.000 into 2; an Indonesian one does it with a comma."""
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame(LOST)})
    assert r.status_code == 200, r.text
    assert r.json()["warnings"] == [
        EATS,
        "Sheet 'Barang' baris 2: jumlah 'Susu' terbaca 1,5 ml. Kalau maksudnya 1500, tulis 1500 tanpa titik atau koma lalu impor lagi",
        "Sheet 'Barang' baris 3: jumlah 'Gula' terbaca 2 g. Kalau maksudnya 2000, tulis 2000 tanpa titik atau koma lalu impor lagi",
        "Sheet 'Barang' baris 3: batas minimum 'Gula' terbaca 1,25 g. Kalau maksudnya 1250, tulis 1250 tanpa titik atau koma lalu impor lagi",
        "Sheet 'Barang' baris 4: jumlah 'Sedotan' terbaca 2,25 pcs. Kalau maksudnya 2250, tulis 2250 tanpa titik atau koma lalu impor lagi",
    ]
    async with session_factory() as s:
        await _set_tenant(s, empty_shop)
        assert (await s.execute(select(Item.current_stock).where(Item.name == "Susu"))).scalar_one() == Decimal("1.5")   # told, not changed

    said = await _import_over_whatsapp(session_factory, empty_shop, LOST)
    assert "Ada 3 baris yang perlu dicek" in said and said.count("terbaca") == 4      # four things in three rows
    assert "Baris 2: jumlah 'Susu' terbaca 1,5 ml. Kalau maksudnya 1500" in said and "'Sedotan'" in said


async def test_a_real_half_is_not_doubted(session_factory, empty_shop):
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame(REAL)})
    assert r.status_code == 200 and r.json()["warnings"] == []
    assert await _import_over_whatsapp(session_factory, empty_shop, REAL) == "Sip"
    # Written as text, Excel left it alone: 1,5 is what the person typed.
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame({"Nama Barang": ["Kue"], "Jumlah": ["1,5"], "Satuan": ["pcs"]})})
    assert r.json()["warnings"] == []


async def test_a_count_is_judged_by_the_unit_the_item_already_has(session_factory, empty_shop):
    """A file with only names and counts: Kopi is kept in kg, Susu in ml."""
    await _import_over_http(empty_shop, {"Barang": pd.DataFrame({"Nama Barang": ["Kopi", "Susu"], "Jumlah": [3, 4000], "Satuan": ["kg", "ml"]})})
    count = {"Nama Barang": ["Kopi", "Susu"], "Jumlah": [1.5, 3]}
    told = (await _import_over_http(empty_shop, {"Barang": pd.DataFrame(count)}, numbers="file")).json()["warnings"]
    assert len(told) == 1 and "'Susu' terbaca 3 ml" in told[0], told
    said = await _import_over_whatsapp(session_factory, empty_shop, count)
    assert "'Susu' terbaca 3 ml" in said and "Kopi" not in said


async def test_a_conversion_that_lost_its_thousands_is_told_but_a_spoon_and_a_recipe_are_not(session_factory, empty_shop):
    """19.000 ml in a gallon became 19. A spoon really holds 15 ml, and one cup really takes 1,5 g."""
    r = await _import_over_http(empty_shop, {
        "Barang": pd.DataFrame({"Nama Barang": ["Kopi", "Garam", "Telur"], "Jumlah": [10, 900, 30], "Satuan": ["pcs", "g", "pcs"], "Harga Modal": [5000, 10, 2000]}),
        "Satuan": pd.DataFrame({"Kode": ["galon", "sdm"]}),
        "Konversi": pd.DataFrame({"Dari": ["galon", "sdm"], "Ke": ["ml", "ml"], "Faktor": [19, 15]}),
        "Resep": pd.DataFrame({"Barang": ["Kopi", "Kopi"], "Bahan": ["Garam", "Telur"], "Jumlah": [1.5, 1.5], "Satuan": ["g", "pcs"]}),
    })
    assert r.status_code == 200, r.text
    assert r.json()["warnings"] == [
        "Sheet 'Konversi' baris 2: faktor konversi galon→ml terbaca 19. Kalau maksudnya 19000, tulis 19000 tanpa titik atau koma lalu impor lagi"]


def _rows(told):
    """(row, what the remark is about) of every remark about a row, in the order they are told."""
    about = re.compile(r"(?:baris|row) (\d+): (jumlah|batas minimum|harga|faktor)", re.I)
    return [(int(m[1]), "price" if m[2] == "harga" else "count") for m in map(about.search, told) if m]


async def test_counts_are_told_before_prices_in_the_order_of_the_file(session_factory, empty_shop):
    """The milk that became 3,5 ml stops the till: it may not hide behind the prices."""
    n = 14
    sheet = {"Nama Barang": [f"Barang {k}" for k in range(n)], "Jumlah": [3.5 if k in (4, 12) else 700 for k in range(n)], "Satuan": ["ml"] * n,
             "Harga Jual": [12.5] * n, "Batas Minimum": [1.5 if k == 12 else 100 for k in range(n)]}
    r = await _import_over_http(empty_shop, {
        "Barang": pd.DataFrame(sheet),
        "Varian": pd.DataFrame({"Barang": ["Barang 0"], "Varian": ["Besar"], "Harga Jual": [15]}),
        "Konversi": pd.DataFrame({"Dari": ["galon"], "Ke": ["ml"], "Faktor": [19]}),
        "Satuan": pd.DataFrame({"Kode": ["galon"]}), "Catatan": pd.DataFrame({"a": [1]}),
    })
    assert r.status_code == 200, r.text
    told = r.json()["warnings"]
    assert told[0] == EATS and "Catatan" in told[1]                          # the whole file, then a sheet left out
    assert _rows(told) == [(6, "count"), (14, "count"), (14, "count"), (2, "count"), *((k + 2, "price") for k in range(n)), (2, "price")]
    assert "Konversi" in told[5] and "Varian" in told[-1]

    said = (await _import_over_whatsapp(session_factory, empty_shop, sheet)).splitlines()
    assert f"Ada {n} baris yang perlu dicek" in said[4] and said[5] == f"- {EATS}"
    assert _rows(said) == [(6, "count"), (14, "count"), (14, "count"), *((k, "price") for k in range(2, 8))]
    assert said[-1] == "_+8 lainnya_"                                        # 18 lines, 10 shown

    # More counts than fit: the rest is counted, and no price stands where a count could.
    said = await _import_over_whatsapp(session_factory, empty_shop, {**sheet, "Jumlah": [3.5] * n})
    assert _rows(said.splitlines()) == [(k, "count") for k in range(2, 11)] and said.endswith("_+20 lainnya_"), said


async def test_a_row_left_out_stands_among_the_counts(session_factory, empty_shop):
    said = await _import_over_whatsapp(session_factory, empty_shop, {
        "Nama Barang": ["Kopi", "Teh", "Susu"], "Jumlah": [3, "1.500", 1.5], "Satuan": ["pcs", "g", "ml"], "Harga Jual": [12.5, 0, 0]})
    assert re.findall(r"Baris \d: \w+ (?:jual )?'\w+'", said) == ["Baris 3: jumlah 'Teh'", "Baris 4: jumlah 'Susu'", "Baris 2: harga jual 'Kopi'"], said


@pytest.mark.parametrize("lang, says", [("id", "Sheet 'Barang' baris 3: dilewati, nama barangnya kosong"), ("en", "Sheet 'Barang' row 3: skipped, the item name is empty")])
async def test_a_row_without_a_name_is_told(session_factory, empty_shop, lang, says):
    """A dish whose name was forgotten used to vanish: the import said it went well."""
    async with session_factory() as s:
        (await s.get(Business, empty_shop)).language_preference = lang
        await s.commit()
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame(
        {"Nama Barang": ["Kopi", None, "  ", "Teh", None], "Jumlah": [3, 5, None, 2, 0], "Satuan": ["pcs"] * 5, "Harga Jual": [12000, 15000, None, 9000, 0]})})
    assert r.status_code == 200, r.text
    assert r.json()["items_created"] == 2
    assert r.json()["warnings"] == [says]                                    # an empty line, or a formula pulled down, is nothing to tell


async def test_a_small_jar_is_not_doubted_and_a_part_of_a_gram_is(empty_shop):
    """45 gram of pepper is a jar. 9 gram or 12,5 gram is 9.000 or 12.500 that went through Excel."""
    grams = [45, 10, 20, 9, 1, 12.5, 750.25, 0.5]
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame({
        "Nama Barang": [f"Bumbu {k}" for k in range(8)], "Jumlah": grams, "Satuan": ["gram", "ml", "cc", "g", "gr", "gram", "ml", "g"],
        "Batas Minimum": [20, 10, 15, 0, 0, 0, 0, 0]})})
    assert [int(m) for m in re.findall(r"'Bumbu (\d)' terbaca", r.text)] == [3, 4, 5, 6], r.text


@pytest.mark.parametrize("unit", ["g.", "Gr.", "grm", "mili", "ML.", "pcs.", "bh", "btr", "lbr", "saset", "potong", "ptg", "tusuk", "slice"])
async def test_a_unit_written_another_way_is_known(empty_shop, unit):
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame({"Nama Barang": ["Susu"], "Jumlah": [1.5], "Satuan": [unit]})})
    assert "'Susu' terbaca 1,5" in r.text, r.text


async def test_a_half_that_is_normal_is_not_doubted(empty_shop):
    units = ["gelas", "porsi", "ekor", "kg.", "liter", "botol", "bungkus", "loyang", "unit"]
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame({"Nama Barang": units, "Jumlah": [1.5] * len(units), "Satuan": units})})
    assert r.json()["warnings"] == []


@pytest.mark.parametrize("unit,count,cost,sell,eats", [
    ("ml", 1.5, 20, 0, True), ("pcs", 1.2, 0, 0, True),                # nobody counts a part of a ml or a piece
    ("pcs", 5, 0, 12.5, True), ("pcs", 5, 0, 15, True), ("kg", 5, 95, 0, True), ("butir", 90, 2, 0, True),   # nothing is that cheap
    ("pcs", 1200, 60, 0, False), ("pcs", 1200, 62.5, 0, False),        # a straw can be: asked about, but it proves nothing
    ("lembar", 100, 1500, 200, False),                                 # and so can a carrier bag
    ("g", 5, 100, 0, False), ("kg", 1.5, 40000, 0, False), ("pcs", 2, 9000, 15000, False),
])
async def test_only_a_cell_that_proves_it_says_this_excel_eats_thousands(session_factory, empty_shop, unit, count, cost, sell, eats):
    sheet = {"Nama Barang": ["Barang", "Gula"], "Jumlah": [count, 2], "Satuan": [unit, "pcs"], "Harga Modal": [cost, 9000], "Harga Jual": [sell, 0]}
    told = (await _import_over_http(empty_shop, {"Barang": pd.DataFrame(sheet)})).json()["warnings"]
    assert (told[:1] == [EATS], told.count(EATS)) == (eats, int(eats)), told
    said = await _import_over_whatsapp(session_factory, empty_shop, sheet)
    assert said.count(EATS) == int(eats) and ("Ada 1 baris" in said) == bool(told), said


@pytest.mark.parametrize("column,fits,too_big", [
    ("Jumlah", 999_999_999, 10_000_000_000), ("Jumlah", 999_999_999, 999_999_999.9999), ("Batas Minimum", 999_999_999, 1_000_000_000),
    ("Harga Modal", 9_999_999_999, 10_000_000_000), ("Harga Jual", 9_999_999_999, 1e40), ("Harga Jual", 9_999_999_999, -10_000_000_000),
])
async def test_a_number_the_database_cannot_hold_is_named(session_factory, empty_shop, column, fits, too_big):
    """A real number cell, not text: it goes round everything that only looks at text."""
    def sheet(value):
        return {"Nama Barang": ["Gula", "Teh"], "Jumlah": [5, 7], "Satuan": ["pcs", "pcs"], "Harga Modal": [0, 0], "Harga Jual": [0, 0],
                "Batas Minimum": [0, 0], column: [value, 1]}
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame(sheet(too_big))})
    assert r.status_code == 422 and "baris 2" in r.json()["detail"] and "terlalu besar" in r.json()["detail"], r.text
    said = await _import_over_whatsapp(session_factory, empty_shop, sheet(too_big))
    assert "Baris 2" in said and "'Gula'" in said and "terlalu besar" in said and "1 barang baru" in said, said
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame(sheet(fits))})
    assert r.status_code == 200, r.text


async def test_a_number_too_big_in_the_other_sheets_is_named(empty_shop):
    big = 10_000_000_000
    r = await _import_over_http(empty_shop, {
        "Barang": pd.DataFrame({"Nama Barang": ["Kopi", "Susu"], "Jumlah": [5, 7], "Satuan": ["pcs", "ml"]}),
        "Varian": pd.DataFrame({"Barang": ["Kopi"], "Varian": ["Besar"], "Harga Jual": [big]}),
        "Pilihan": pd.DataFrame({"Barang": ["Kopi"], "Kelompok": ["Gula"], "Pilihan": ["Ekstra"], "Tambahan Harga": [big]}),
        "Konversi": pd.DataFrame({"Dari": ["kg"], "Ke": ["g"], "Faktor": [big]}),
        "Resep": pd.DataFrame({"Barang": ["Kopi"], "Bahan": ["Susu"], "Jumlah": [big]}),
    })
    assert r.status_code == 422 and r.json()["detail"].count("terlalu besar") == 4, r.text


async def test_numbers_that_fit_but_make_one_that_does_not_are_named(session_factory, empty_shop):
    """The books hold count x cost, and a conversion is kept both ways."""
    gula = {"Nama Barang": ["Gula", "Teh"], "Jumlah": [10, 5], "Satuan": ["pcs", "pcs"], "Harga Modal": [2000, 100]}
    assert (await _import_over_http(empty_shop, {"Barang": pd.DataFrame(gula)})).status_code == 200
    r = await _import_over_http(empty_shop, {
        "Barang": pd.DataFrame({**gula, "Jumlah": [999_999_999, 7]}), "Konversi": pd.DataFrame({"Dari": ["kg"], "Ke": ["ml"], "Faktor": [10_000_000]})})
    assert r.status_code == 422, r.text
    assert "jumlah stok 'Gula' '999999999' terlalu besar" in r.json()["detail"] and "faktor konversi kg→ml '10000000' terlalu besar" in r.json()["detail"]
    said = await _import_over_whatsapp(session_factory, empty_shop, {**gula, "Jumlah": [999_999_999, 7]})
    assert "Baris 2: jumlah 'Gula' '999999999' terlalu besar, barang ini dilewati" in said and "1 barang diperbarui" in said, said
    async with session_factory() as s:
        await _set_tenant(s, empty_shop)
        assert dict((await s.execute(select(Item.name, Item.current_stock))).all()) == {"Gula": 10, "Teh": 7}
    r = await _import_over_http(empty_shop, {"Barang": pd.DataFrame({**gula, "Jumlah": [4_000_000, 7]}), "Konversi": pd.DataFrame({"Dari": ["kg"], "Ke": ["ml"], "Faktor": [1_000_000]})}, numbers="file")
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("lang", ["en", "id"])
async def test_an_import_speaks_one_language(session_factory, empty_shop, lang):
    async with session_factory() as s:
        (await s.get(Business, empty_shop)).language_preference = lang
        await s.commit()
    refused = await _import_over_http(empty_shop, {"Items": pd.DataFrame({"Name": ["Milk", "Tea"], "Qty": [-1, "12rb"], "Price": [12000, "abc"]})})
    assert refused.status_code == 422
    told = await _import_over_http(empty_shop, {"Items": pd.DataFrame({**LOST, "Harga Jual": [12.5, 15, 0]}), "Notes": pd.DataFrame({"a": [1]})})
    assert told.status_code == 200 and len(told.json()["warnings"]) == 8, told.text
    said = [refused.json()["detail"], *told.json()["warnings"], await _import_over_whatsapp(session_factory, empty_shop, LOST),
            await _import_over_whatsapp(session_factory, empty_shop, {"Nama": ["Milk"], "Stok": ["12rb"]})]
    other = re.compile(r"\b(baris|masalah|disimpan|mengubah|jumlah|harga|terbaca|kalau|tulis|angka|dilewati|diabaikan|perlu|barang)\b" if lang == "en"
                       else r"\b(row|rows|problems?|saved|turns|check|quantity|price|read|type|number|skipped|must|import again|attention|items?)\b", re.I)
    for line in said:
        assert not other.search(re.sub(r"'[^']*'", "", line)), line
    assert refused.json()["detail"].startswith("Import cancelled — 3 problems in 2 rows, nothing saved. " if lang == "en"
                                               else "Impor dibatalkan — 3 masalah di 2 baris, tidak ada yang disimpan. ")
