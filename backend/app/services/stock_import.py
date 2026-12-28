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
from decimal import ROUND_HALF_UP, Decimal

import openpyxl
import pandas as pd
from openpyxl.utils import get_column_letter
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import insert_rows
from app.models import Business, Item, ItemVariant, StockMovement
from app.services.ledger import one_at_a_time
from app.services.number_text import UnclearNumber, lost_thousands, read_number, suspiciously_low, unclear_text
from app.services.stock import MONEY, QTY, StockChange, write_stock

logger = logging.getLogger("stock_import")

HEADER_SYNONYMS = {
    "name": {"nama", "nama barang", "nama item", "item", "item name", "barang", "produk", "name", "product", "product name"},
    "quantity": {"jumlah", "stok", "stock", "qty", "quantity", "banyak", "jml", "kuantiti"},
    "unit": {"satuan", "unit", "uom"},
    "cost_price": {"harga modal", "modal", "cost", "harga beli", "cost price", "kos"},
    "sell_price": {"harga jual", "jual", "price", "sell price", "harga", "sale price"},
    "reorder_threshold": {"batas", "minimum", "min", "reorder", "batas minimum", "min stok", "min stock", "min. stock", "minimum stock", "reorder threshold"},
}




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


FIELD_KINDS = {"quantity": "quantity", "cost_price": "price", "sell_price": "price", "reorder_threshold": "quantity"}
FIELD_LABELS = {
    "id": {"quantity": "jumlah", "cost_price": "harga modal", "sell_price": "harga jual", "reorder_threshold": "batas minimum",
           "price_delta": "tambahan harga"},
    "en": {"quantity": "quantity", "cost_price": "cost price", "sell_price": "sell price", "reorder_threshold": "min stock",
           "price_delta": "extra price"},
}


class Remark(str):
    """One thing the import says back. `place` is where it stands in the list: a row
    left out or a doubted count (0), a doubted price (1) or mere news (2), then its
    sheet and row. A plain text is about more than a row and stands before them.
    `eaten`: that cell can only hold this because Excel ate its thousands."""

    def __new__(cls, text: str, place: tuple = (), eaten: bool = False):
        self = super().__new__(cls, text)
        self.place, self.eaten = place, eaten
        return self


EXCEL_EATS = {
    "id": "Excel ini mengubah 2.000 jadi 2. Cek juga jumlah yang bulat.",
    "en": "This Excel turns 2,000 into 2. Check the whole-number counts too.",
}


def in_order(warnings: list[str], lang: str = "id") -> list[str]:
    """Counts before prices, because a wrong count stops the till, and each in the
    order of the file. "2.000" pcs arrives as 2 and looks right, so when another
    cell proves what this Excel does, that is said first."""
    told = sorted(warnings, key=lambda w: getattr(w, "place", ()))
    return [EXCEL_EATS[lang], *told] if any(getattr(w, "eaten", False) for w in told) else told


def too_much(item: Item | None, quantity: Decimal | None) -> UnclearNumber | None:
    """A count that fits its own column, while its worth at the item's cost does not fit the books."""
    if item is None or quantity is None or abs(quantity - item.current_stock) * (item.cost_price or 0) < Decimal("9999999999.995"):
        return None
    return UnclearNumber(f"{quantity.normalize():f}", too_big=True)


def low_price_text(field: str, name: str, value: Decimal, lang: str = "id") -> str:
    label = FIELD_LABELS[lang][field]
    n = f"{value.normalize():f}"
    if lang == "en":
        return f"{label} of '{name}' was read as Rp {n}. If that lost its thousands, type it in full without a mark and import again"
    return f"{label} '{name}' terbaca Rp {n.replace('.', ',')}. Kalau ribuannya hilang, tulis angka lengkap tanpa titik lalu impor lagi"


def lost_count_text(what: str, cell, unit: str, lang: str = "id") -> str:
    """`what` was counted, and Excel seems to have eaten its thousands."""
    value = Decimal(str(cell))
    n, full = f"{value.normalize():f} {unit}".strip(), f"{value * 1000:.0f}"
    if lang == "en":
        return f"{what} was read as {n}. If you meant {full}, type {full} without a point or comma and import again"
    return f"{what} terbaca {n.replace('.', ',')}. Kalau maksudnya {full}, tulis {full} tanpa titik atau koma lalu impor lagi"


def parse_stock_template(data: bytes, *, lang: str = "id") -> tuple[list[dict], list[str]]:
    """Returns (rows, warnings). Pure — no DB. Raises StockTemplateError when
    the sheet has no recognizable name+quantity columns. A row with a number
    that is not clear is left out and named in the warnings; `quantity` is None
    when the count was left blank."""
    refuse_unfolding(data)
    try:
        # pandas would read a text "12.500" as 12.5, and an item called "None" as an empty cell
        df = pd.read_excel(io.BytesIO(data), dtype=object, keep_default_na=False, na_values=[""])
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
            cells = [record[mapping[f]] for f in FIELD_KINDS if f in mapping]
            if any(not pd.isna(v) and str(v).strip("0., ") for v in cells):  # its name was forgotten; not an empty line
                warnings.append(Remark(f"row {idx + 2}: skipped, the item name is empty" if lang == "en" else
                                       f"baris {idx + 2}: dilewati, nama barangnya kosong", (0, 0, idx + 2)))
            continue
        read: dict[str, Decimal | None] = {}
        problem = None
        at = f"{'row' if lang == 'en' else 'baris'} {idx + 2}"
        for field, kind in FIELD_KINDS.items():
            try:
                read[field] = read_number(record[mapping[field]], kind) if field in mapping else None
            except UnclearNumber as exc:
                skipped = "skipped" if lang == "en" else "barang ini dilewati"
                problem = f"{at}: {FIELD_LABELS[lang][field]} '{name}' {unclear_text(exc, lang)}, {skipped}"
                break
        if problem:
            warnings.append(Remark(problem, (0, 0, idx + 2)))
            continue
        qty = read["quantity"]
        if qty is not None and qty < 0:
            warnings.append(Remark(f"{at}: negative quantity for '{name}' skipped" if lang == "en" else
                                   f"{at}: jumlah negatif untuk '{name}' dilewati", (0, 0, idx + 2)))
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
                "unit_given": "unit" in mapping and not pd.isna(record[mapping["unit"]]),
                "cost_price": read["cost_price"] or Decimal(0),
                "sell_price": read["sell_price"] or Decimal(0),
                "reorder_threshold": read["reorder_threshold"] or Decimal(0),
                "row": idx + 2,
                "at": at,
                "counts": {f: record[mapping[f]] for f in ("quantity", "reorder_threshold") if f in mapping},
            }
        )
        for field in ("cost_price", "sell_price"):
            if suspiciously_low(read[field], field, rows[-1]["unit"]):
                warnings.append(Remark(f"{at}: {low_price_text(field, name, read[field], lang)}", (1, 0, idx + 2),
                                       suspiciously_low(read[field], field, rows[-1]["unit"], surely=True)))
    if not rows and not warnings:
        raise StockTemplateError("no_rows: no usable item rows found")
    return rows, warnings


async def plan_stock_template(
    session: AsyncSession, business: Business, rows: list[dict]
) -> tuple[list[StockChange], dict]:
    """Makes the items that are new, and says what has to change on those already
    there. No sale waits for any of this; the caller gives the changes to
    `write_stock`, as the last thing it does. A second import of this café waits
    here, so that it finds the items the first one made.

    `row["counts"]` holds the count cells as Excel gave them and `row["at"]` where
    they stand. Doubts about them are returned as `warnings`, from here because only
    the item itself knows its unit: a file may leave that column out."""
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
            {"id": ids[key], "business_id": business.id, "name": row["name"], "unit": row["unit"], "current_stock": row["quantity"] or Decimal(0),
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

    created, updated, changes, warnings = [], [], [], []
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    for row in rows:
        key = row["name"].lower()
        there = None if new.get(key) is row else known[key]
        if why := too_much(there, row["quantity"]):
            skipped = "skipped" if lang == "en" else "barang ini dilewati"
            warnings.append(Remark(f"{row['at']}: {FIELD_LABELS[lang]['quantity']} '{row['name']}' {unclear_text(why, lang)}, {skipped}", (0, 0, row["row"])))
            continue
        unit = there.unit if there is not None else row["unit"]
        for field, cell in row.get("counts", {}).items():
            if lost_thousands(cell, unit):
                what = f"{FIELD_LABELS[lang][field]} {'of ' if lang == 'en' else ''}'{row['name']}'"
                warnings.append(Remark(f"{row['at']}: {lost_count_text(what, cell, unit, lang)}", (0, 0, row["row"]), cell % 1 != 0))
        if there is None:
            created.append(row["name"])
            continue
        # An Excel template is a stock count: opname rows in the same
        # transaction (M2-T2). Cost is the template's cost price when given;
        # a blank count is "not counted", never zero.
        item = there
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
        "warnings": warnings,
    }


async def write_counts(session: AsyncSession, changes: list[StockChange]) -> None:
    await write_stock(session, changes, reason="opname", source_type="stock_import", now=datetime.now(timezone.utc))


async def apply_stock_template(session: AsyncSession, business: Business, rows: list[dict], *, keep_prices: bool = False) -> dict:
    """`keep_prices`: the file is a count. The prices and the minimum of an item that is
    there already stay, and `prices_kept` names those the file has otherwise:
    (item, column, now, in the file)."""
    changes, result = await plan_stock_template(session, business, rows)
    if keep_prices:
        kept = result["prices_kept"] = []
        for c in changes:
            for column in ("sell_price", "cost_price", "reorder_threshold"):
                places = QTY if column == "reorder_threshold" else MONEY
                value = c.fields.pop(column, None)
                if value is not None and (value := value.quantize(places, rounding=ROUND_HALF_UP)) != getattr(c.item, column):
                    kept.append((c.item, column, getattr(c.item, column), value))
    await write_counts(session, changes)
    return result
