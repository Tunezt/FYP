"""Excel stock-template import (onboarding Scenario 1) — deterministic parsing
with openpyxl/pandas, deliberately a separate code path from the vision
pipeline. Quantities are ABSOLUTE (it's an opening-stock sheet): matching items
are set, unknown items are created.

Header matching is forgiving (Indonesian/Malay/English synonyms, any casing)
because owners will edit the template or export from whatever they already use.
"""
import asyncio
import io
import logging
import threading
import zipfile
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation

import openpyxl
import pandas as pd
from openpyxl.utils import get_column_letter
from sqlalchemy import ARRAY, Text, any_, literal, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Item
from app.services.catalog import ensure_default_variant, sync_default_from_item
from app.services.stock import hold_stock, open_item_stock, set_absolute_stock

logger = logging.getLogger("stock_import")

HEADER_SYNONYMS = {
    "name": {"nama", "nama barang", "nama item", "item", "item name", "barang", "produk", "name", "product", "product name"},
    "quantity": {"jumlah", "stok", "stock", "qty", "quantity", "banyak", "jml", "kuantiti"},
    "unit": {"satuan", "unit", "uom"},
    "cost_price": {"harga modal", "modal", "cost", "harga beli", "cost price", "kos"},
    "sell_price": {"harga jual", "jual", "price", "sell price", "harga", "sale price"},
    "reorder_threshold": {"batas", "minimum", "min", "reorder", "batas minimum", "min stok", "min stock", "min. stock", "minimum stock", "reorder threshold"},
}


MAX_NUMBER = Decimal(10) ** 9   # no stock count or price is larger; the columns end just above it


class StockTemplateError(Exception):
    """Raised when the file can't be understood at all (wrong file, no headers)."""


MAX_UNPACKED_BYTES = 40 * 1024 * 1024
MAX_ROWS, MAX_COLUMNS, MAX_CELLS = 20_000, 200, 400_000


class StockTemplateTooBig(StockTemplateError):
    """Mostly an ordinary file with something stray far below or beside the table,
    so the owner is told where to look. `id` and `en` are shown as they are."""

    def __init__(self, id: str, en: str):
        super().__init__(f"too_big: {en}")
        self.id, self.en = id, en


def refuse_unfolding(data: bytes) -> None:
    """An .xlsx is a zip. A few KB can unpack to gigabytes, and one value in the
    very last cell makes pandas build all seventeen billion before it. Either
    stops the whole server, tills included, so the size is looked at first."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            unpacked = sum(info.file_size for info in z.infolist())
    except zipfile.BadZipFile as exc:
        raise StockTemplateError(f"unreadable_file: {exc}") from exc
    if unpacked > MAX_UNPACKED_BYTES:
        raise StockTemplateTooBig(
            "Isi berkas terlalu besar. Hapus gambar dan sheet yang tidak dipakai, atau pecah jadi beberapa berkas.",
            "The file holds too much. Remove pictures and unused sheets, or split it into several files.",
        )
    cells = 0
    try:
        book = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        for sheet in book.worksheets:
            for n, row in enumerate(sheet.iter_rows(values_only=True), 1):
                cells += len(row)
                if n > MAX_ROWS:
                    raise StockTemplateTooBig(
                        f"Sheet '{sheet.title}' terlalu besar: ada isi atau format di bawah baris {MAX_ROWS:,}. "
                        .replace(",", ".") + "Hapus semua baris di bawah tabel, simpan, lalu kirim lagi.",
                        f"Sheet '{sheet.title}' is too big: there is content or formatting below row {MAX_ROWS:,}. "
                        "Delete all rows below the table, save, and send it again.",
                    )
                if len(row) > MAX_COLUMNS:
                    far = get_column_letter(len(row))
                    raise StockTemplateTooBig(
                        f"Sheet '{sheet.title}' terlalu besar: ada isi atau format sampai kolom {far}. "
                        "Hapus semua kolom di kanan tabel, simpan, lalu kirim lagi.",
                        f"Sheet '{sheet.title}' is too big: there is content or formatting up to column {far}. "
                        "Delete all columns to the right of the table, save, and send it again.",
                    )
                if cells > MAX_CELLS:
                    raise StockTemplateTooBig(
                        "Isi berkas terlalu besar. Pecah jadi beberapa berkas, lalu kirim satu per satu.",
                        "The file holds too much. Split it into several files and send them one by one.",
                    )
    except StockTemplateError:
        raise
    except Exception as exc:
        raise StockTemplateError(f"unreadable_file: {exc}") from exc


_reading = threading.Lock()


async def read_alone(parse, data: bytes, **options):
    """Reads a spreadsheet beside the server's own work instead of in it, and one
    at a time: a full-size file takes seconds and a few hundred MB, and tills
    keep selling meanwhile."""
    def work():
        if not _reading.acquire(timeout=30):
            raise StockTemplateTooBig(
                "Masih membaca berkas lain. Tunggu sebentar, lalu kirim lagi.",
                "Still reading another file. Wait a moment, then send it again.",
            )
        try:
            return parse(data, **options)
        finally:
            _reading.release()

    return await asyncio.to_thread(work)


def _map_headers(columns: list[str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for col in columns:
        normalized = str(col).strip().lower()
        for field, synonyms in HEADER_SYNONYMS.items():
            if normalized in synonyms and field not in mapping:
                mapping[field] = col
    return mapping


def _dec(value, default: str = "0") -> Decimal:
    if pd.isna(value):
        return Decimal(default)
    try:
        number = Decimal(str(value).replace(",", "."))
        return number if number.is_finite() and abs(number) < MAX_NUMBER else Decimal(default)
    except (InvalidOperation, ValueError):
        return Decimal(default)


def parse_stock_template(data: bytes) -> tuple[list[dict], list[str]]:
    """Returns (rows, warnings). Pure — no DB. Raises StockTemplateError when
    the sheet has no recognizable name+quantity columns."""
    refuse_unfolding(data)
    try:
        df = pd.read_excel(io.BytesIO(data))
    except Exception as exc:
        raise StockTemplateError(f"unreadable_file: {exc}") from exc

    mapping = _map_headers(list(df.columns))
    if "name" not in mapping or "quantity" not in mapping:
        raise StockTemplateError("missing_columns: need at least a name and quantity column")

    rows: list[dict] = []
    warnings: list[str] = []
    for idx, record in df.iterrows():
        name = str(record[mapping["name"]]).strip() if not pd.isna(record[mapping["name"]]) else ""
        if not name or name.lower() == "nan":
            continue
        qty = _dec(record[mapping["quantity"]])
        if qty < 0:
            warnings.append(f"row {idx + 2}: negative quantity for '{name}' skipped")
            continue
        rows.append(
            {
                "name": name,
                "quantity": qty,
                "unit": (
                    str(record[mapping["unit"]]).strip()
                    if "unit" in mapping and not pd.isna(record[mapping["unit"]])
                    else "pcs"
                ),
                "cost_price": _dec(record[mapping["cost_price"]]) if "cost_price" in mapping else Decimal(0),
                "sell_price": _dec(record[mapping["sell_price"]]) if "sell_price" in mapping else Decimal(0),
                "reorder_threshold": (
                    _dec(record[mapping["reorder_threshold"]])
                    if "reorder_threshold" in mapping
                    else Decimal(0)
                ),
            }
        )
    if not rows:
        raise StockTemplateError("no_rows: no usable item rows found")
    return rows, warnings


async def apply_stock_template(
    session: AsyncSession, business: Business, rows: list[dict]
) -> dict:
    created, updated = [], []
    names = literal([row["name"] for row in rows], ARRAY(Text))
    known = (await session.execute(select(Item.id).where(Item.name.ilike(any_(names))))).scalars().all()
    await hold_stock(session, known)
    for row in rows:
        existing = (
            await session.execute(
                select(Item).where(Item.name.ilike(row["name"])).limit(1)
            )
        ).scalar_one_or_none()
        # An Excel template is a stock count: opname rows in the same
        # transaction (M2-T2). Cost is the template's cost price when given.
        known_cost = row["cost_price"] if row["cost_price"] > 0 else None
        if existing is None:
            item = Item(
                business_id=business.id,
                name=row["name"],
                unit=row["unit"],
                current_stock=row["quantity"],
                cost_price=row["cost_price"],
                sell_price=row["sell_price"],
                reorder_threshold=row["reorder_threshold"],
            )
            session.add(item)
            await session.flush()
            await open_item_stock(
                session, item, reason="opname", source_type="stock_import", unit_cost=known_cost
            )
            default_vname = "Regular" if getattr(business, "language_preference", "id") == "en" else "Standar"
            await ensure_default_variant(session, item, default_name=default_vname)  # M4-T1
            created.append(row["name"])
        else:
            await set_absolute_stock(
                session, existing, row["quantity"], reason="opname",
                source_type="stock_import", unit_cost=known_cost, now=datetime.now(timezone.utc),
            )
            if row["cost_price"] > 0:
                existing.cost_price = row["cost_price"]
            if row["sell_price"] > 0:
                existing.sell_price = row["sell_price"]
            if row["reorder_threshold"] > 0:
                existing.reorder_threshold = row["reorder_threshold"]
            if row["cost_price"] > 0 or row["sell_price"] > 0:
                await sync_default_from_item(session, existing)  # M4-T1
            updated.append(existing.name)
    await session.flush()
    return {
        "saved": True,
        "items_created": created,
        "items_updated": updated,
        "total_rows": len(rows),
    }
