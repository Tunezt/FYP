"""Excel stock-template import (onboarding Scenario 1) — deterministic parsing
with openpyxl/pandas, deliberately a separate code path from the vision
pipeline. Quantities are ABSOLUTE (it's an opening-stock sheet): matching items
are set, unknown items are created.

Header matching is forgiving (Indonesian/Malay/English synonyms, any casing)
because owners will edit the template or export from whatever they already use.
"""
import io
import logging
from datetime import datetime, timezone
from decimal import Decimal

import pandas as pd
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Item
from app.services.catalog import ensure_default_variant, sync_default_from_item
from app.services.number_text import UnclearNumber, lost_thousands, read_number, suspiciously_low, unclear_text
from app.services.stock import open_item_stock, set_absolute_stock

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
    try:
        df = pd.read_excel(io.BytesIO(data), dtype=object)  # pandas would read a text "12.500" as 12.5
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
        read: dict[str, Decimal | None] = {}
        problem = None
        for field, kind in FIELD_KINDS.items():
            try:
                read[field] = read_number(record[mapping[field]], kind) if field in mapping else None
            except UnclearNumber as exc:
                skipped = "skipped" if lang == "en" else "barang ini dilewati"
                problem = f"{'row' if lang == 'en' else 'baris'} {idx + 2}: {FIELD_LABELS[lang][field]} '{name}' {unclear_text(exc, lang)}, {skipped}"
                break
        if problem:
            warnings.append(problem)
            continue
        qty = read["quantity"]
        if qty is not None and qty < 0:
            warnings.append(f"row {idx + 2}: negative quantity for '{name}' skipped" if lang == "en" else
                            f"baris {idx + 2}: jumlah negatif untuk '{name}' dilewati")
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
                "cost_price": read["cost_price"] or Decimal(0),
                "sell_price": read["sell_price"] or Decimal(0),
                "reorder_threshold": read["reorder_threshold"] or Decimal(0),
                "at": f"{'row' if lang == 'en' else 'baris'} {idx + 2}",
                "counts": {f: record[mapping[f]] for f in ("quantity", "reorder_threshold") if f in mapping},
            }
        )
        for field in ("cost_price", "sell_price"):
            if suspiciously_low(read[field], field, rows[-1]["unit"]):
                warnings.append(f"{'row' if lang == 'en' else 'baris'} {idx + 2}: {low_price_text(field, name, read[field], lang)}")
    if not rows and not warnings:
        raise StockTemplateError("no_rows: no usable item rows found")
    return rows, warnings


async def apply_stock_template(
    session: AsyncSession, business: Business, rows: list[dict]
) -> dict:
    """`row["counts"]` holds the count cells as Excel gave them and `row["at"]` where
    they stand. Doubts about them are returned as `warnings`, from here because only
    the item itself knows its unit: a file may leave that column out."""
    created, updated, warnings = [], [], []
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    for row in rows:
        existing = (
            await session.execute(
                select(Item).where(Item.name.ilike(row["name"])).limit(1)
            )
        ).scalar_one_or_none()
        unit = existing.unit if existing is not None else row["unit"]
        for field, cell in row.get("counts", {}).items():
            if lost_thousands(cell, unit):
                what = f"{FIELD_LABELS[lang][field]} {'of ' if lang == 'en' else ''}'{row['name']}'"
                warnings.append(f"{row['at']}: {lost_count_text(what, cell, unit, lang)}")
        # An Excel template is a stock count: opname rows in the same
        # transaction (M2-T2). Cost is the template's cost price when given.
        known_cost = row["cost_price"] if row["cost_price"] > 0 else None
        if existing is None:
            item = Item(
                business_id=business.id,
                name=row["name"],
                unit=row["unit"],
                current_stock=row["quantity"] or Decimal(0),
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
            if row["quantity"] is not None:  # a blank count is "not counted", never zero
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
        "warnings": warnings,
    }
