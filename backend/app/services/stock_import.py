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
import uuid
import zipfile
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation

import openpyxl
import pandas as pd
from openpyxl.utils import get_column_letter
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import insert_rows
from app.models import Business, Item, ItemVariant, StockMovement
from app.services.ledger import one_at_a_time
from app.services.stock import StockChange, write_stock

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


async def plan_stock_template(
    session: AsyncSession, business: Business, rows: list[dict]
) -> tuple[list[StockChange], dict]:
    """Makes the items that are new, and says what has to change on those already
    there. No sale waits for any of this; the caller gives the changes to
    `write_stock`, as the last thing it does. A second import of this café waits
    here, so that it finds the items the first one made."""
    await one_at_a_time(session, "import", business.id)
    known: dict[str, Item] = {}
    for item in (await session.execute(select(Item).order_by(Item.created_at, Item.id))).scalars():
        known.setdefault(item.name.lower(), item)
    new: dict[str, dict] = {}
    for row in rows:
        if row["name"].lower() not in known:
            new.setdefault(row["name"].lower(), row)

    def cost(row: dict) -> Decimal | None:
        return row["cost_price"] if row["cost_price"] > 0 else None

    if new:
        ids = {key: uuid.uuid4() for key in new}
        await insert_rows(session, Item, [
            {"id": ids[key], "business_id": business.id, "name": row["name"], "unit": row["unit"], "current_stock": row["quantity"],
             "cost_price": row["cost_price"], "sell_price": row["sell_price"], "reorder_threshold": row["reorder_threshold"],
             "uom_id": row.get("uom_id")} for key, row in new.items()])
        made = {i.id: i for i in (await session.execute(select(Item).where(Item.id.in_(ids.values())))).scalars()}
        known |= {key: made[ids[key]] for key in new}
        # An opening count is where an item's history starts; none when it opens empty.
        if opened := [{"id": uuid.uuid4(), "business_id": business.id, "item_id": known[key].id, "qty_delta": known[key].current_stock,
                       "reason": "opname", "source_type": "stock_import", "unit_cost": cost(row)}
                      for key, row in new.items() if known[key].current_stock]:
            await insert_rows(session, StockMovement, opened)
        default_vname = "Regular" if getattr(business, "language_preference", "id") == "en" else "Standar"
        await insert_rows(session, ItemVariant, [          # M4-T1
            {"id": uuid.uuid4(), "business_id": business.id, "item_id": i.id, "name": default_vname, "sell_price": i.sell_price,
             "cost_price": i.cost_price, "is_default": True, "is_active": True} for i in made.values()])

    created, updated, changes = [], [], []
    for row in rows:
        key = row["name"].lower()
        if new.get(key) is row:
            created.append(row["name"])
            continue
        # An Excel template is a stock count: opname rows in the same
        # transaction (M2-T2). Cost is the template's cost price when given.
        item = known[key]
        fields = {f: row[f] for f in ("cost_price", "sell_price", "reorder_threshold") if row[f] > 0}
        if item.uom_id is None and row.get("uom_id"):
            fields["uom_id"] = row["uom_id"]
        changes.append(StockChange(item, count=row["quantity"], unit_cost=cost(row), fields=fields))
        updated.append(item.name)
    return changes, {
        "saved": True,
        "items_created": created,
        "items_updated": updated,
        "total_rows": len(rows),
    }


async def write_counts(session: AsyncSession, changes: list[StockChange]) -> None:
    await write_stock(session, changes, reason="opname", source_type="stock_import", now=datetime.now(timezone.utc))


async def apply_stock_template(session: AsyncSession, business: Business, rows: list[dict]) -> dict:
    changes, result = await plan_stock_template(session, business, rows)
    await write_counts(session, changes)
    return result
