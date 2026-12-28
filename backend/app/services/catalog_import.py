"""Bulk catalogue import from one Excel workbook (roadmap M4-T6).

Sheets (names matched loosely, Indonesian or English, any casing):

  Barang    items      — the existing stock template (nama, jumlah, satuan, harga modal, harga jual, batas)
  Varian    variants   — barang, varian, harga jual, harga modal, sku, utama (ya/tidak)
  Pilihan   modifiers  — barang, kelompok, jenis (single/multi), wajib (ya/tidak), pilihan, tambahan harga, default
  Satuan    uoms       — kode, nama
  Konversi  conversions— dari, ke, faktor
  Resep     recipes    — barang, varian (blank = Standar), bahan, jumlah, satuan

A workbook whose only sheet is the old single-sheet stock template still works.

Three phases, deliberately separate:
  parse     pure: bytes → rows per sheet, structural errors (unreadable file, missing columns)
  validate  rows + what already exists (items, variants, units) → every row-level error
            at once, with sheet and row number, in Indonesian
  apply     writes everything in the caller's transaction. It is only ever called
            with a clean validation, and any failure inside it propagates so the
            caller rolls back: ALL OR NOTHING.
"""
from __future__ import annotations

import io
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal

import pandas as pd
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Item, ItemVariant, Modifier, ModifierGroup, Uom
from app.services import catalog, units
from app.services.ledger import one_at_a_time
from app.services.number_text import Kind, UnclearNumber, lost_thousands, read_number, suspiciously_low, unclear_text
from app.services.stock import StockChange
from app.services.stock_import import (
    HEADER_SYNONYMS, Remark, StockTemplateError, _map_headers, in_order, lost_count_text, low_price_text, plan_stock_template, read_alone,
    refuse_unfolding, too_much, write_counts,
)

SHEETS = {
    "items": {"barang", "stok", "items", "item", "stock", "produk"},
    "variants": {"varian", "variants", "variant", "ukuran"},
    "modifiers": {"pilihan", "modifier", "modifiers", "tambahan"},
    "uoms": {"satuan", "uom", "uoms", "units", "unit"},
    "conversions": {"konversi", "conversions", "conversion"},
    "recipes": {"resep", "recipes", "recipe", "bahan"},
}

COLUMNS = {
    "variants": {
        "item": {"barang", "item", "item name", "nama barang", "produk", "product", "product name"},
        "name": {"varian", "nama varian", "variant", "ukuran", "size"},
        "sell_price": HEADER_SYNONYMS["sell_price"],
        "cost_price": HEADER_SYNONYMS["cost_price"],
        "sku": {"sku", "kode"},
        "is_default": {"utama", "default", "standar", "regular"},
    },
    "modifiers": {
        "item": {"barang", "item", "item name", "nama barang", "produk", "product", "product name"},
        "group": {"kelompok", "grup", "group", "option group", "pertanyaan"},
        "selection": {"jenis", "tipe", "selection", "type"},
        "is_required": {"wajib", "required"},
        "name": {"pilihan", "nama pilihan", "modifier", "option", "choice"},
        "price_delta": {"tambahan harga", "harga tambahan", "tambahan", "price", "harga", "delta", "extra price", "price add-on", "surcharge"},
        "is_default": {"default", "bawaan", "utama"},
    },
    "uoms": {"code": {"kode", "code", "satuan", "unit", "uom"}, "name": {"nama", "name", "keterangan"}},
    "conversions": {
        "from": {"dari", "from", "dari satuan"},
        "to": {"ke", "to", "ke satuan"},
        "factor": {"faktor", "factor", "nilai", "isi"},
    },
    "recipes": {
        "item": {"barang", "item", "item name", "nama barang", "produk", "product", "product name"},
        "variant": {"varian", "variant", "ukuran", "size"},
        "component": {"bahan", "komponen", "component", "ingredient", "bahan baku"},
        "quantity": {"jumlah", "qty", "quantity", "takaran", "banyak"},
        "uom": {"satuan", "unit", "uom"},
    },
}

ITEM_NUMBERS: dict[str, Kind] = {
    "quantity": "quantity", "cost_price": "price", "sell_price": "price", "reorder_threshold": "quantity",
}

# One of these holds hundreds of grams or ml. A spoon, a shot or a sachet does not.
BIG_UNITS = {
    "kg", "liter", "dus", "box", "karton", "carton", "sak", "karung", "sack", "galon", "gallon", "jerigen", "ember",
    "botol", "bottle", "kaleng", "can", "pouch", "pack",
}

YES = {"ya", "y", "yes", "true", "1", "1.0", "x", "✓", "utama", "default"}
SINGLE = {"single", "satu", "tunggal", "one", "1", "radio"}
MULTI = {"multi", "banyak", "multiple", "many", "checkbox", "lebih dari satu"}


class CatalogImportInvalid(Exception):
    """Validation failed: `errors` names every problem, and `rows` is how many
    rows they are in (one row can have several). Nothing was written."""

    def __init__(self, errors: list[str]):
        self.errors = errors
        self.rows = len({e.split(":", 1)[0] for e in errors})  # "Sheet 'Barang' baris 2"; a sheet name cannot hold a colon
        super().__init__("; ".join(errors))


@dataclass
class Workbook:
    items: list[dict] = field(default_factory=list)
    variants: list[dict] = field(default_factory=list)
    modifiers: list[dict] = field(default_factory=list)
    uoms: list[dict] = field(default_factory=list)
    conversions: list[dict] = field(default_factory=list)
    recipes: list[dict] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    sheet_names: dict[str, str] = field(default_factory=dict)  # kind -> actual sheet name

    def row_count(self) -> int:
        return sum(len(getattr(self, k)) for k in SHEETS)


def _norm(v) -> str:
    return "" if v is None or (isinstance(v, float) and pd.isna(v)) else str(v).strip()


def _lower(v) -> str:
    return _norm(v).lower()


def _yes(v) -> bool:
    return _lower(v) in YES


def _num(v, kind: Kind) -> Decimal | None:
    """Decimal or None when blank/unclear (callers decide if that is an error)."""
    try:
        return read_number(v, kind)
    except UnclearNumber:
        return None


def _unclear(v, kind: Kind, lang: str) -> str | None:
    """What is wrong with a cell that holds something, but not a clear number."""
    try:
        read_number(v, kind)
    except UnclearNumber as exc:
        return unclear_text(exc, lang)
    return None


def _place(rank: int, kind: str, row: int) -> tuple:
    return rank, list(SHEETS).index(kind), row


def _sheet_kind(name: str) -> str | None:
    n = _lower(name)
    for kind, names in SHEETS.items():
        if n in names:
            return kind
    return None


def _map(columns, spec: dict[str, set[str]]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for col in columns:
        n = _lower(col)
        for field_name, names in spec.items():
            if n in names and field_name not in mapping:
                mapping[field_name] = col
    return mapping


def _cell(record, mapping, field_name):
    return record[mapping[field_name]] if field_name in mapping else None


# ── parse ───────────────────────────────────────────────────────────────────

def parse_catalog_workbook(data: bytes, *, lang: str = "id") -> Workbook:
    refuse_unfolding(data)
    try:
        book = pd.read_excel(io.BytesIO(data), sheet_name=None, dtype=object)  # pandas would read a text "12.500" as 12.5
    except Exception as exc:
        raise StockTemplateError(f"unreadable_file: {exc}") from exc

    wb = Workbook()
    kinds = {name: _sheet_kind(name) for name in book}
    if not any(kinds.values()):
        if len(book) == 1:  # the old single-sheet stock template
            kinds = {next(iter(book)): "items"}
        else:
            raise StockTemplateError("missing_sheets: no recognizable sheet (Barang, Varian, Pilihan, Satuan, Konversi, Resep)")

    for name, kind in kinds.items():
        if kind is None:
            wb.warnings.append(
                f"Sheet '{name}' skipped (unrecognized sheet name)"
                if lang == "en" else f"Sheet '{name}' diabaikan (nama tidak dikenali)"
            )
            continue
        wb.sheet_names[kind] = name
        df = book[name]
        if kind == "items":
            mapping = _map_headers(list(df.columns))
            if "name" not in mapping or "quantity" not in mapping:
                raise StockTemplateError(f"missing_columns: sheet '{name}' needs a name and quantity column")
            for idx, r in df.iterrows():
                item_name = _norm(r[mapping["name"]])
                raw = {f: _cell(r, mapping, f) for f in ITEM_NUMBERS}
                if not item_name or item_name.lower() == "nan":
                    if any(_norm(v).strip("0., ") for v in raw.values()):  # a dish whose name was forgotten, not an empty line or a formula pulled down
                        wb.warnings.append(Remark(
                            f"Sheet '{name}' row {idx + 2}: skipped, the item name is empty" if lang == "en"
                            else f"Sheet '{name}' baris {idx + 2}: dilewati, nama barangnya kosong", _place(0, kind, idx + 2)))
                    continue
                wb.items.append({
                    "row": idx + 2, "name": item_name, "unit": _norm(_cell(r, mapping, "unit")) or "pcs", "raw": raw,
                    **{f: _num(raw[f], kind) if f in mapping else Decimal(0) for f, kind in ITEM_NUMBERS.items()},
                })
            continue
        spec = COLUMNS[kind]
        mapping = _map(list(df.columns), spec)
        required = {
            "variants": ("item", "name"), "modifiers": ("item", "group", "name"), "uoms": ("code",),
            "conversions": ("from", "to", "factor"), "recipes": ("item", "component", "quantity"),
        }[kind]
        missing = [c for c in required if c not in mapping]
        if missing:
            raise StockTemplateError(f"missing_columns: sheet '{name}' needs {', '.join(missing)}")
        for idx, r in df.iterrows():
            row = {"row": idx + 2}
            for field_name in spec:
                row[field_name] = _cell(r, mapping, field_name)
            if all(_norm(v) == "" for k, v in row.items() if k != "row"):
                continue
            getattr(wb, kind).append(row)
    return wb


# ── validate ────────────────────────────────────────────────────────────────

@dataclass
class Existing:
    items: dict[str, Item]                       # lower name -> Item
    variants: set[tuple[str, str]]               # (lower item, lower variant)
    uoms: dict[str, Uom]                         # lower code -> Uom
    groups: set[tuple[str, str]]                 # (lower item, lower group)


async def load_existing(session: AsyncSession) -> Existing:
    items = {i.name.lower(): i for i in (await session.execute(select(Item))).scalars()}
    by_id = {i.id: i.name.lower() for i in items.values()}
    variants = {
        (by_id[v.item_id], v.name.lower())
        for v in (await session.execute(select(ItemVariant))).scalars() if v.item_id in by_id
    }
    uoms = {u.code.lower(): u for u in (await session.execute(select(Uom))).scalars()}
    groups = {
        (by_id[g.item_id], g.name.lower())
        for g in (await session.execute(select(ModifierGroup))).scalars() if g.item_id in by_id
    }
    return Existing(items=items, variants=variants, uoms=uoms, groups=groups)


def validate_catalog_workbook(wb: Workbook, existing: Existing, *, lang: str = "id") -> list[str]:
    en = lang == "en"
    default_vnames = {catalog.DEFAULT_VARIANT_NAME.lower(), "regular"}
    errors: list[str] = []
    S = wb.sheet_names

    def at(kind: str, row: int) -> str:
        return f"Sheet '{S.get(kind, kind)}' {'row' if en else 'baris'} {row}"

    def err(kind: str, row: int, message: str) -> None:
        errors.append(f"{at(kind, row)}: {message}")

    def low(kind: str, row: int, field_name: str, name: str, value: Decimal | None, unit: str = "") -> None:
        if suspiciously_low(value, field_name, unit):
            wb.warnings.append(Remark(f"{at(kind, row)}: {low_price_text(field_name, name, value, lang)}", _place(1, kind, row),
                                      suspiciously_low(value, field_name, unit, surely=True)))

    sheet_items: dict[str, dict] = {}
    for r in wb.items:
        key = r["name"].lower()
        if key in sheet_items:
            err("items", r["row"], f"item '{r['name']}' is listed twice" if en else f"barang '{r['name']}' ditulis dua kali")
            continue
        sheet_items[key] = r
        r["at"] = at("items", r["row"])
        if why := _unclear(r["raw"]["quantity"], "quantity", lang):
            err("items", r["row"], f"stock quantity for '{r['name']}' {why}" if en else f"jumlah stok '{r['name']}' {why}")
        elif r["quantity"] is None or r["quantity"] < 0:
            err("items", r["row"], f"stock quantity for '{r['name']}' must be zero or more" if en else f"jumlah stok '{r['name']}' harus angka nol atau lebih")
        elif big := too_much(existing.items.get(key), r["quantity"]):
            err("items", r["row"], f"stock quantity for '{r['name']}' {unclear_text(big, lang)}" if en else f"jumlah stok '{r['name']}' {unclear_text(big, lang)}")
        item_fields = (
            (("cost_price", "cost price"), ("sell_price", "sell price"), ("reorder_threshold", "min stock"))
            if en else
            (("cost_price", "harga modal"), ("sell_price", "harga jual"), ("reorder_threshold", "batas minimum"))
        )
        for f, label in item_fields:
            if why := _unclear(r["raw"][f], ITEM_NUMBERS[f], lang):
                err("items", r["row"], f"{label} for '{r['name']}' {why}" if en else f"{label} '{r['name']}' {why}")
            elif r[f] is None or r[f] < 0:
                err("items", r["row"], f"{label} for '{r['name']}' must be zero or more" if en else f"{label} '{r['name']}' harus angka nol atau lebih")
            elif ITEM_NUMBERS[f] == "price":
                low("items", r["row"], f, r["name"], r[f], r["unit"])

    def known_item(name: str) -> bool:
        return name.lower() in sheet_items or name.lower() in existing.items

    sheet_variants: set[tuple[str, str]] = set()
    for r in wb.variants:
        item, name = _norm(r["item"]), _norm(r["name"])
        if not item or not known_item(item):
            err("variants", r["row"], f"unknown item '{item or '?'}'" if en else f"barang '{item or '?'}' tidak dikenal")
            continue
        if not name:
            err("variants", r["row"], f"variant name for '{item}' is empty" if en else f"nama varian untuk '{item}' kosong")
            continue
        key = (item.lower(), name.lower())
        if key in sheet_variants:
            err("variants", r["row"], f"variant '{name}' for '{item}' is listed twice" if en else f"varian '{name}' untuk '{item}' ditulis dua kali")
        sheet_variants.add(key)
        variant_fields = (("sell_price", "sell price"), ("cost_price", "cost price")) if en else (("sell_price", "harga jual"), ("cost_price", "harga modal"))
        for f, label in variant_fields:
            v = _num(r[f], "price")
            low("variants", r["row"], f, f"{item} {name}", v, sheet_items.get(item.lower(), {}).get("unit", ""))
            if why := _unclear(r[f], "price", lang):
                err("variants", r["row"], f"{label} for variant '{name}' {why}" if en else f"{label} varian '{name}' {why}")
            elif v is not None and v < 0:
                err("variants", r["row"], f"{label} for variant '{name}' must be zero or more" if en else f"{label} varian '{name}' harus angka nol atau lebih")

    def known_variant(item: str, variant: str) -> bool:
        key = (item.lower(), variant.lower())
        return key in sheet_variants or key in existing.variants or variant.lower() in default_vnames

    seen_mod: set[tuple[str, str, str]] = set()
    for r in wb.modifiers:
        item, group, name = _norm(r["item"]), _norm(r["group"]), _norm(r["name"])
        if not item or not known_item(item):
            err("modifiers", r["row"], f"unknown item '{item or '?'}'" if en else f"barang '{item or '?'}' tidak dikenal")
            continue
        if not group or not name:
            err("modifiers", r["row"], f"option group or choice name for '{item}' is empty" if en else f"kelompok atau nama pilihan untuk '{item}' kosong")
            continue
        sel = _lower(r["selection"])
        if sel and sel not in SINGLE | MULTI:
            err("modifiers", r["row"], f"unknown selection type '{_norm(r['selection'])}' (use single or multi)" if en else f"jenis '{_norm(r['selection'])}' tidak dikenal (pakai single atau multi)")
        delta = _num(r["price_delta"], "price")
        low("modifiers", r["row"], "price_delta", name, delta)
        if why := _unclear(r["price_delta"], "price", lang):
            err("modifiers", r["row"], f"extra price for '{name}' {why}" if en else f"tambahan harga '{name}' {why}")
        elif delta is not None and delta < 0:
            err("modifiers", r["row"], f"extra price for '{name}' must be zero or more" if en else f"tambahan harga '{name}' harus angka nol atau lebih")
        key = (item.lower(), group.lower(), name.lower())
        if key in seen_mod:
            err("modifiers", r["row"], f"option '{name}' in group '{group}' is listed twice" if en else f"pilihan '{name}' di kelompok '{group}' ditulis dua kali")
        seen_mod.add(key)

    sheet_uoms: set[str] = set()
    for r in wb.uoms:
        code = _norm(r["code"])
        if not code:
            err("uoms", r["row"], "unit code is empty" if en else "kode satuan kosong")
            continue
        if code.lower() in sheet_uoms:
            err("uoms", r["row"], f"unit '{code}' is listed twice" if en else f"satuan '{code}' ditulis dua kali")
        sheet_uoms.add(code.lower())

    def known_uom(code: str) -> bool:
        c = units._UNIT_ALIASES.get(code.lower(), code.lower())
        return c in sheet_uoms or c in existing.uoms or c in {u for u, _ in units.STANDARD_UOMS}

    for r in wb.conversions:
        f, t = _norm(r["from"]), _norm(r["to"])
        factor = _num(r["factor"], "quantity")
        for code in (f, t):
            if not code or not known_uom(code):
                err("conversions", r["row"], f"unknown unit '{code or '?'}'" if en else f"satuan '{code or '?'}' tidak dikenal")
        if f and t and f.lower() == t.lower():
            err("conversions", r["row"], f"source and target units are the same ('{f}')" if en else f"satuan asal dan tujuan sama ('{f}')")
        if why := _unclear(r["factor"], "quantity", lang):
            err("conversions", r["row"], f"conversion factor {f or '?'}→{t or '?'} {why}" if en else f"faktor konversi {f or '?'}→{t or '?'} {why}")
        elif factor is None or factor <= 0:
            err("conversions", r["row"], f"conversion factor {f or '?'}→{t or '?'} must be greater than zero" if en else f"faktor konversi {f or '?'}→{t or '?'} harus lebih dari nol")
        elif factor > 2_000_000:  # the way back, 1/factor, is kept in six decimals
            why = unclear_text(UnclearNumber(_norm(r["factor"]), too_big=True), lang)
            err("conversions", r["row"], f"conversion factor {f or '?'}→{t or '?'} {why}" if en else f"faktor konversi {f or '?'}→{t or '?'} {why}")
        elif units._UNIT_ALIASES.get(f.lower(), f.lower()) in BIG_UNITS and lost_thousands(r["factor"], t, factor=True):
            what = f"conversion factor {f}→{t}" if en else f"faktor konversi {f}→{t}"
            wb.warnings.append(Remark(f"{at('conversions', r['row'])}: {lost_count_text(what, r['factor'], '', lang)}", _place(0, "conversions", r["row"])))

    default_recipe_variant = "Regular" if en else catalog.DEFAULT_VARIANT_NAME
    seen_recipe: set[tuple[str, str, str]] = set()
    for r in wb.recipes:
        item, comp = _norm(r["item"]), _norm(r["component"])
        variant = _norm(r["variant"]) or default_recipe_variant
        qty, uom = _num(r["quantity"], "quantity"), _norm(r["uom"])
        if not item or not known_item(item):
            err("recipes", r["row"], f"unknown item '{item or '?'}'" if en else f"barang '{item or '?'}' tidak dikenal")
            continue
        if not known_variant(item, variant):
            err("recipes", r["row"], f"unknown variant '{variant}' for '{item}'" if en else f"varian '{variant}' untuk '{item}' tidak dikenal")
        if not comp or not known_item(comp):
            err("recipes", r["row"], f"unknown ingredient '{comp or '?'}'" if en else f"bahan '{comp or '?'}' tidak dikenal")
        elif comp.lower() == item.lower():
            err("recipes", r["row"], f"ingredient '{comp}' cannot be the item itself" if en else f"bahan '{comp}' tidak boleh barang itu sendiri")
        if why := _unclear(r["quantity"], "quantity", lang):
            err("recipes", r["row"], f"ingredient quantity for '{comp or '?'}' {why}" if en else f"jumlah bahan '{comp or '?'}' {why}")
        elif qty is None or qty <= 0:
            err("recipes", r["row"], f"ingredient quantity for '{comp or '?'}' must be greater than zero" if en else f"jumlah bahan '{comp or '?'}' harus lebih dari nol")
        if uom and not known_uom(uom):
            err("recipes", r["row"], f"unknown unit '{uom}'" if en else f"satuan '{uom}' tidak dikenal")
        key = (item.lower(), variant.lower(), comp.lower())
        if key in seen_recipe:
            err("recipes", r["row"], f"ingredient '{comp}' for '{item} / {variant}' is listed twice" if en else f"bahan '{comp}' untuk '{item} / {variant}' ditulis dua kali")
        seen_recipe.add(key)

    return errors


# ── apply ───────────────────────────────────────────────────────────────────

async def apply_catalog_workbook(session: AsyncSession, business: Business, wb: Workbook) -> dict:
    """Write everything, in dependency order, in the caller's transaction. What
    touches items that are already sold is collected and written last."""
    counts = {"uoms": 0, "conversions": 0, "items_created": 0, "items_updated": 0,
              "variants": 0, "modifier_groups": 0, "modifiers": 0, "recipe_lines": 0}

    # 1. Units, then conversions.
    for r in wb.uoms:
        code = _norm(r["code"])
        if await units.uom_by_code(session, code) is None:
            await units.create_uom(session, business.id, code=code, name=_norm(r["name"]) or code)
            counts["uoms"] += 1
    for r in wb.conversions:
        f = await units.uom_by_code(session, _norm(r["from"]))
        t = await units.uom_by_code(session, _norm(r["to"]))
        try:
            await units.create_conversion(session, business.id, from_uom=f, to_uom=t, factor=_num(r["factor"], "quantity"))
            counts["conversions"] += 1
        except units.UomInvalid as exc:
            if exc.code != "duplicate":
                raise
            is_en = getattr(business, "language_preference", "id") == "en"
            wb.warnings.append(Remark(
                f"Conversion {f.code}→{t.code} already exists, skipped"
                if is_en else f"Konversi {f.code}→{t.code} sudah ada, dilewati",
                _place(2, "conversions", r["row"]),
            ))

    # 2. Items (the existing stock-template semantics: absolute counts, upsert by name),
    # linked to a unit when the unit text is a known code.
    todo: dict[uuid.UUID, StockChange] = {}
    if wb.items:
        uoms = {u.code.lower(): u.id for u in (await session.execute(select(Uom))).scalars()}
        rows = [
            {"name": r["name"], "quantity": r["quantity"], "unit": r["unit"], "cost_price": r["cost_price"],
             "sell_price": r["sell_price"], "reorder_threshold": r["reorder_threshold"],
             "uom_id": uoms.get(units._UNIT_ALIASES.get(r["unit"].lower(), r["unit"].lower())),
             "row": r["row"], "at": r["at"], "counts": {f: r["raw"][f] for f, kind in ITEM_NUMBERS.items() if kind == "quantity"}}
            for r in wb.items
        ]
        changes, result = await plan_stock_template(session, business, rows)
        todo = {c.item.id: c for c in changes}
        wb.warnings += result["warnings"]
        counts["items_created"] = len(result.get("items_created", []))
        counts["items_updated"] = len(result.get("items_updated", []))

    # 3. Variants (create, or update prices of an existing one). The default one's
    # prices are the item's prices.
    for r in wb.variants:
        item = await _item_by_name(session, _norm(r["item"]))
        name = _norm(r["name"])
        variant = await _variant_by_name(session, item.id, name)
        sell, cost = _num(r["sell_price"], "price"), _num(r["cost_price"], "price")
        prices = {k: v for k, v in (("sell_price", sell), ("cost_price", cost)) if v is not None}
        planned = todo[item.id].fields if item.id in todo else {}
        if variant is None:
            variant = await catalog.create_variant(
                session, item, name=name, sell_price=sell if sell is not None else planned.get("sell_price", item.sell_price),
                cost_price=cost if cost is not None else Decimal(0), sku=_norm(r.get("sku")) or None,
            )
        else:
            for column, value in {**prices, **({"sku": _norm(r["sku"])} if _norm(r.get("sku")) else {})}.items():
                setattr(variant, column, value)
            variant.updated_at = datetime.now(timezone.utc)
        if _yes(r.get("is_default")) and not variant.is_default:
            before = await catalog.default_variant(session, item.id)
            if before is not None:
                for column in ("sell_price", "cost_price"):
                    setattr(before, column, planned.get(column, getattr(before, column)))
                before.is_default = False
                await session.flush()       # never two at once: the database allows one
            variant.is_default = True
            prices = {"sell_price": variant.sell_price, "cost_price": variant.cost_price}
        await session.flush()
        if variant.is_default and prices:
            todo.setdefault(item.id, StockChange(item)).fields.update(prices)
        counts["variants"] += 1

    # 4. Modifier groups and their choices.
    for r in wb.modifiers:
        item = await _item_by_name(session, _norm(r["item"]))
        gname, mname = _norm(r["group"]), _norm(r["name"])
        group = await _group_by_name(session, item.id, gname)
        if group is None:
            sel = "multi" if _lower(r["selection"]) in MULTI else "single"
            group = await catalog.create_modifier_group(
                session, item, name=gname, selection=sel, is_required=_yes(r["is_required"]),
            )
            counts["modifier_groups"] += 1
        mod = (
            await session.execute(
                select(Modifier).where(Modifier.group_id == group.id, func.lower(Modifier.name) == mname.lower())
            )
        ).scalar_one_or_none()
        delta = _num(r["price_delta"], "price") or Decimal(0)
        if mod is None:
            await catalog.create_modifier(session, group, name=mname, price_delta=delta, is_default=_yes(r["is_default"]))
        else:
            await catalog.update_modifier(session, mod, price_delta=delta, is_default=_yes(r["is_default"]) or None, is_active=True)
        counts["modifiers"] += 1

    # 5. Recipes, keyed on the variant.
    default_vname = "Regular" if getattr(business, "language_preference", "id") == "en" else catalog.DEFAULT_VARIANT_NAME
    for r in wb.recipes:
        item = await _item_by_name(session, _norm(r["item"]))
        vname = _norm(r["variant"]) or default_vname
        variant = await _variant_by_name(session, item.id, vname)
        if variant is None and vname.lower() in (catalog.DEFAULT_VARIANT_NAME.lower(), "regular"):
            variant = (
                await session.execute(
                    select(ItemVariant).where(ItemVariant.item_id == item.id, ItemVariant.is_default.is_(True))
                )
            ).scalar_one_or_none()
        component = await _item_by_name(session, _norm(r["component"]))
        uom_code = _norm(r["uom"])
        uom = await units.uom_by_code(session, uom_code) if uom_code else None
        await catalog.set_recipe_line(session, variant, component, quantity=_num(r["quantity"], "quantity"), uom_id=uom.id if uom else None)
        counts["recipe_lines"] += 1

    # 6. Last: from here on the tills wait.
    await write_counts(session, list(todo.values()))
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    return {"saved": True, **counts, "rows": wb.row_count(), "warnings": in_order(wb.warnings, lang)}


async def _item_by_name(session: AsyncSession, name: str) -> Item | None:
    return (await session.execute(select(Item).where(func.lower(Item.name) == name.lower()).limit(1))).scalar_one_or_none()


async def _variant_by_name(session: AsyncSession, item_id: uuid.UUID, name: str) -> ItemVariant | None:
    return (
        await session.execute(
            select(ItemVariant).where(ItemVariant.item_id == item_id, func.lower(ItemVariant.name) == name.lower())
        )
    ).scalar_one_or_none()


async def _group_by_name(session: AsyncSession, item_id: uuid.UUID, name: str) -> ModifierGroup | None:
    return (
        await session.execute(
            select(ModifierGroup).where(ModifierGroup.item_id == item_id, func.lower(ModifierGroup.name) == name.lower())
        )
    ).scalar_one_or_none()


async def import_catalog(session: AsyncSession, business: Business, data: bytes) -> dict:
    """parse → validate → apply. Raises StockTemplateError (file/structure) or
    CatalogImportInvalid (row errors) BEFORE anything is written."""
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    wb = await read_alone(parse_catalog_workbook, data, lang=lang)
    await one_at_a_time(session, "import", business.id)     # a second one checks against what the first one made
    errors = validate_catalog_workbook(wb, await load_existing(session), lang=lang)
    if errors:
        raise CatalogImportInvalid(errors)
    return await apply_catalog_workbook(session, business, wb)
