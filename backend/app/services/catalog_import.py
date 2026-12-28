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
  compare   what the file says about something that is there already, against what the
            café has now. The owner decides which of the two counts (`NumbersDiffer`)
  apply     writes everything in the caller's transaction. It is only ever called
            with a clean validation, and any failure inside it propagates so the
            caller rolls back: ALL OR NOTHING.

A file is as old as the day it was made. Meanwhile dishes were sold and prices
changed, so a number of something that exists is never replaced without asking.
What is left out of the file stays as it is; a recipe quantity of 0 takes that
ingredient out. A downloaded file says itself how old it is and what it said then
(`catalog_download`): there only what the owner typed counts.
"""
from __future__ import annotations

import hashlib
import io
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import ROUND_HALF_UP, Decimal

import pandas as pd
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import as_rows, insert_rows
from app.core.stale import ChangedElsewhere
from app.models import Business, Item, ItemVariant, Modifier, ModifierGroup, RecipeLine, StockMovement, Uom, UomConversion
from app.models.models import _tick, in_entry_order, keep_entry_order
from app.services import catalog, catalog_download, units
from app.services.at_hand import convert
from app.services.catalog_download import Download
from app.services.ledger import one_at_a_time
from app.services.number_text import Kind, UnclearNumber, lost_thousands, read_number, suspiciously_low, unclear_text
from app.services.stock import MONEY, QTY, StockChange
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
    notes: list[str] = field(default_factory=list)  # good to know, nothing to do about it
    sheet_names: dict[str, str] = field(default_factory=dict)  # kind -> actual sheet name
    download: Download | None = None        # what the file said when it was downloaded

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


def _key(v) -> str:
    """A name as it is looked up."""
    return _lower(v)


def _unit(v) -> str:
    code = _lower(v).rstrip(".")
    return units._UNIT_ALIASES.get(code, code)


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
        book = pd.read_excel(io.BytesIO(data), sheet_name=None, dtype=object,  # pandas would read a text "12.500" as 12.5
                             keep_default_na=False, na_values=[""])     # and an option called "None" as an empty cell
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
        wb.download = wb.download or catalog_download.unpack(df.columns)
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
                    "unit_given": bool(_norm(_cell(r, mapping, "unit"))),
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
    """What the café has, by the names a file uses."""
    items: dict[str, Item]
    variants: dict[tuple[str, str], ItemVariant]          # (item, size)
    uoms: dict[str, Uom]
    groups: dict[tuple[str, str], ModifierGroup]          # (item, group)
    defaults: dict[uuid.UUID, ItemVariant] = field(default_factory=dict)            # by item: the size its own prices are of
    factors: dict[tuple[uuid.UUID, uuid.UUID], UomConversion] = field(default_factory=dict)
    modifiers: dict[tuple[str, str, str], Modifier] = field(default_factory=dict)   # (item, group, choice)
    lines: dict[uuid.UUID, dict[uuid.UUID, RecipeLine]] = field(default_factory=dict)   # by size, then ingredient, in their order; also those taken out
    twins: dict[str, list[Item]] = field(default_factory=dict)      # the later items with a name that was taken already: no file can mean them

    def uom(self, code) -> Uom | None:
        return self.uoms.get(_unit(code)) or self.uoms.get(_key(code))

    def variant(self, item: Item, name: str) -> ItemVariant | None:
        """The size with this name. "Standar" also stands for a default size that is called something else."""
        found = self.variants.get((_key(item.name), _key(name)))
        return found or (self.defaults.get(item.id) if _key(name) in DEFAULT_NAMES else None)


DEFAULT_NAMES = {catalog.DEFAULT_VARIANT_NAME.lower(), "regular"}


async def load_existing(session: AsyncSession) -> Existing:
    items: dict[str, Item] = {}
    twins: dict[str, list[Item]] = {}
    for i in (await session.execute(select(Item).order_by(Item.created_at, Item.id))).scalars():
        if items.setdefault(_key(i.name), i) is not i:       # of two with one name the first, as in `plan_stock_template`
            twins.setdefault(_key(i.name), []).append(i)
    by_id = {i.id: k for k, i in items.items()}
    variants, defaults = {}, {}
    for v in (await session.execute(select(ItemVariant).order_by(ItemVariant.created_at, ItemVariant.id))).scalars():
        if v.item_id in by_id:
            variants[by_id[v.item_id], _key(v.name)] = v
            if v.is_default:
                defaults[v.item_id] = v
    uoms = {_key(u.code): u for u in (await session.execute(select(Uom).order_by(Uom.created_at, Uom.code))).scalars()}
    factors = {(c.from_uom_id, c.to_uom_id): c for c in (await session.execute(select(UomConversion))).scalars()}
    groups, group_of = {}, {}
    for g in (await session.execute(select(ModifierGroup).order_by(ModifierGroup.sort_order, ModifierGroup.name))).scalars():
        if g.item_id in by_id:
            groups[by_id[g.item_id], _key(g.name)] = g
            group_of[g.id] = (by_id[g.item_id], _key(g.name))
    modifiers = {
        (*group_of[m.group_id], _key(m.name)): m
        for m in (await session.execute(select(Modifier).order_by(Modifier.sort_order, Modifier.name))).scalars() if m.group_id in group_of
    }
    lines: dict[uuid.UUID, dict[uuid.UUID, RecipeLine]] = {}
    for l in (await session.execute(select(RecipeLine).order_by(*in_entry_order(RecipeLine)))).scalars():
        lines.setdefault(l.variant_id, {})[l.component_item_id] = l
    return Existing(items=items, variants=variants, defaults=defaults, uoms=uoms, factors=factors, groups=groups, modifiers=modifiers, lines=lines, twins=twins)


def twins_told(existing: Existing, lang: str, wb: Workbook | None = None) -> dict[str, list[str]]:
    """Items that share a name: a file only knows the first, so it is said which lines are
    not in it. By sheet. With `wb` only what that file is about."""
    en = lang == "en"
    names = {i.id: i.name for i in (*existing.items.values(), *(t for more in existing.twins.values() for t in more))}
    in_file = {_key(r["name"]) for r in wb.items} | {_key(r["component"]) for r in wb.recipes} if wb else existing.twins.keys()
    told: dict[str, list[str]] = {"items": [], "recipes": []}
    for k, more in existing.twins.items():
        if k in in_file:
            n, name = len(more) + 1, existing.items[k].name
            told["items"].append(f"There are {n} items called '{name}'. A file only means the one made first. Rename the other{'' if n == 2 else 's'} on the Inventory page" if en else
                                 f"Ada {n} barang bernama '{name}'. Berkas hanya memakai yang dibuat paling dulu. Ganti nama yang lain di halaman Stok")
    later = {t.id for more in existing.twins.values() for t in more}
    dishes = {_key(r["item"]) for r in wb.recipes} if wb else existing.items.keys()
    several = {v.item_id for v in existing.variants.values() if v.is_active and not v.is_default}
    for v in existing.variants.values():
        if v.is_active and v.item_id in names and _key(names[v.item_id]) in dishes:
            for component, line in existing.lines.get(v.id, {}).items():
                if line.is_active and component in later:
                    dish = names[v.item_id] + (f" ({v.name})" if v.item_id in several else "")
                    told["recipes"].append(f"'{dish}' also uses the other '{names[component]}'. That line is not in the file and stays in the recipe" if en else
                                           f"'{dish}' juga memakai '{names[component]}' yang lain. Baris itu tidak ada di berkas dan tetap di resep")
    return told


def validate_catalog_workbook(wb: Workbook, existing: Existing, *, lang: str = "id", keep: bool = False) -> list[str]:
    """`keep`: the numbers of what is there already are not taken, so nothing is said about them."""
    en = lang == "en"
    errors: list[str] = []
    S = wb.sheet_names

    def at(kind: str, row: int) -> str:
        return f"Sheet '{S.get(kind, kind)}' {'row' if en else 'baris'} {row}"

    def err(kind: str, row: int, message: str) -> None:
        errors.append(f"{at(kind, row)}: {message}")

    def low(kind: str, row: int, field_name: str, name: str, value: Decimal | None, unit: str = "", there=None) -> None:
        if there is not None and (keep or getattr(there, field_name) == value
                                  or wb.download and value is not None and wb.download.untouched(there.id, field_name, _stored(value, field_name))):
            return      # not a number this file brings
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
            elif r[f] is None and key in existing.items:
                pass        # left empty: stays as it is
            elif r[f] is None or r[f] < 0:
                err("items", r["row"], f"{label} for '{r['name']}' must be zero or more" if en else f"{label} '{r['name']}' harus angka nol atau lebih")
            elif ITEM_NUMBERS[f] == "price":
                low("items", r["row"], f, r["name"], r[f], r["unit"], existing.items.get(key))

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
            low("variants", r["row"], f, f"{item} {name}", v, sheet_items.get(item.lower(), {}).get("unit", ""), existing.variants[key] if key in existing.variants else None)
            if why := _unclear(r[f], "price", lang):
                err("variants", r["row"], f"{label} for variant '{name}' {why}" if en else f"{label} varian '{name}' {why}")
            elif v is not None and v < 0:
                err("variants", r["row"], f"{label} for variant '{name}' must be zero or more" if en else f"{label} varian '{name}' harus angka nol atau lebih")

    def known_variant(item: str, variant: str) -> bool:
        key = (item.lower(), variant.lower())
        return key in sheet_variants or key in existing.variants or variant.lower() in DEFAULT_NAMES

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
        low("modifiers", r["row"], "price_delta", name, delta, there=existing.modifiers.get((item.lower(), group.lower(), name.lower())))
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
        elif _factor_there(existing, f, t) == factor:
            pass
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
        elif qty is None or qty < 0:
            err("recipes", r["row"], f"ingredient quantity for '{comp or '?'}' must be a number. Type 0 to take it out of the recipe" if en
                else f"jumlah bahan '{comp or '?'}' harus angka. Tulis 0 untuk mengeluarkannya dari resep")
        elif qty and not qty.quantize(QTY, rounding=ROUND_HALF_UP):
            err("recipes", r["row"], f"ingredient quantity for '{comp or '?'}' is too small. Use a smaller unit, for example g instead of kg" if en
                else f"jumlah bahan '{comp or '?'}' terlalu kecil. Pakai satuan yang lebih kecil, misalnya g, bukan kg")
        if uom and not known_uom(uom):
            err("recipes", r["row"], f"unknown unit '{uom}'" if en else f"satuan '{uom}' tidak dikenal")
        key = (item.lower(), variant.lower(), comp.lower())
        if key in seen_recipe:
            err("recipes", r["row"], f"ingredient '{comp}' for '{item} / {variant}' is listed twice" if en else f"bahan '{comp}' untuk '{item} / {variant}' ditulis dua kali")
        seen_recipe.add(key)

    return errors


# ── compare ─────────────────────────────────────────────────────────────────

@dataclass
class Difference:
    """One number (or name, or on/off) that is not the same in the file. `row` is what holds it now."""
    row: Item | ItemVariant | Modifier | UomConversion
    column: str
    now: Decimal | str | bool
    file: Decimal | str | bool
    item: str
    part: str | None = None     # the size or the choice it belongs to
    unit: str | None = None
    becomes: Decimal | None = None      # a stock that moved since the download: the file's count with that reckoned in
    typed: bool = False         # certainly by the owner: the café still has what the file said when it was downloaded

    def shown(self) -> dict:
        def plain(v):
            return f"{v.normalize():f}" if isinstance(v, Decimal) else v
        return {"item": self.item, "part": self.part, "field": self.column, "now": plain(self.now), "file": plain(self.file), "unit": self.unit, "becomes": plain(self.becomes)}


class NumbersDiffer(ChangedElsewhere):
    """Nothing was saved: the owner has to say which numbers count. `now` goes to the
    page, which offers the two ways; an older page shows the text."""

    def __init__(self, differences: list[Difference], recipes: list[dict], at: datetime, lang: str, *, again: bool = False):
        shown = [d.shown() for d in differences]
        lines = [difference_text(d, lang) for d in differences]
        if len(lines) > 40:
            lines[40:] = [f"and {len(lines) - 40} more" if lang == "en" else f"dan {len(lines) - 40} lainnya"]
        n = len(differences)
        head = (f"{n} number{'' if n == 1 else 's'} in the file differ{'s' if n == 1 else ''} from what you have now. Reload this page, then import again to choose. Nothing was saved. "
                if lang == "en" else
                f"{n} angka di berkas beda dengan yang sekarang. Muat ulang halaman ini, lalu impor lagi untuk memilih. Belum ada yang disimpan. ")
        super().__init__(head + " | ".join(lines), {
            "differences": shown, "recipes": recipes, "again": again, "seen": f"{at.isoformat()}~{_mark(differences)}",
            "typed": all(d.typed for d in differences)})


def _mark(differences: list[Difference]) -> str:
    return hashlib.sha256(repr(sorted(str(d.shown()) for d in differences)).encode()).hexdigest()[:32]


FIELDS = {
    "id": {"sell_price": "harga jual", "cost_price": "harga modal", "price_delta": "tambahan harga", "current_stock": "stok",
           "reorder_threshold": "batas minimum", "factor": "isi", "sku": "SKU", "default_size": "varian utama"},
    "en": {"sell_price": "sell price", "cost_price": "cost price", "price_delta": "extra price", "current_stock": "stock",
           "reorder_threshold": "min stock", "factor": "factor", "sku": "SKU", "default_size": "default variant"},
}


def _said(column: str, v, lang: str, unit: str | None = None) -> str:
    if not isinstance(v, Decimal):
        return v or ("empty" if lang == "en" else "kosong")
    n = f"{v.normalize():,f}"
    n = n if lang == "en" else n.translate({44: ".", 46: ","})
    return f"Rp {n}" if column in ("sell_price", "cost_price", "price_delta") else f"{n} {unit or ''}".strip()


def difference_text(d: Difference, lang: str = "id") -> str:
    """"Es Kopi Susu: harga jual Rp 35.000, di berkas Rp 32.000"."""
    en = lang == "en"
    name = d.item + (f", {d.part}" if d.part else "")
    if d.column == "is_active":
        return f"{name}: switched off, still in the file" if en else f"{name}: dimatikan, di berkas masih ada"
    if d.column == "is_default":
        yes, no = ("the default choice", "not the default choice") if en else ("pilihan bawaan", "bukan pilihan bawaan")
        return f"{name}: {yes if d.now else no}, {'in the file' if en else 'di berkas'} {yes if d.file else no}"
    now, file = (_said(d.column, v, lang, d.unit) for v in (d.now, d.file))
    after = "" if d.becomes is None else f", {'becomes' if en else 'jadi'} {_said(d.column, d.becomes, lang, d.unit)}"
    return f"{name}: {FIELDS[lang][d.column]} {now}, {'in the file' if en else 'di berkas'} {file}{after}"


_FACTOR = Decimal("0.000001")
_PLACES = {"sell_price": MONEY, "cost_price": MONEY, "price_delta": MONEY, "current_stock": QTY, "reorder_threshold": QTY, "factor": _FACTOR}


def _stored(value: Decimal, column: str) -> Decimal:
    """As the database would keep it: half a cent more is no difference."""
    return Decimal(value).quantize(_PLACES[column], rounding=ROUND_HALF_UP)


def _factor_there(existing: Existing, f: str, t: str) -> Decimal | None:
    a, b = existing.uom(f), existing.uom(t)
    there = existing.factors.get((a.id, b.id)) if a and b else None
    return there.factor if there else None


def _other_unit(where: str, item: Item, unit: str, lang: str) -> str:
    return (f"{where}: the unit of '{item.name}' is {unit} in the file and {item.unit} here, so its numbers were not changed" if lang == "en" else
            f"{where}: satuan '{item.name}' di berkas {unit}, di sini {item.unit}, jadi angkanya tidak diubah")


def compare_numbers(wb: Workbook, existing: Existing, stock: dict[uuid.UUID, Decimal] | None = None, *, lang: str = "id") -> list[Difference]:
    """Everything the file would change on what is there already, in the order of the file.
    `stock`: what an item had when the owner looked, if that is not what it has now.
    Of a downloaded file only what was typed since; a sale, a delivery, a count or a new
    price in the app after the download is no difference."""
    en = lang == "en"
    out: list[Difference] = []
    down = wb.download

    # The default size and its item have one price. Said in both sheets, the Varian sheet wins.
    default_rows: dict[uuid.UUID, dict] = {}
    for r in wb.variants:
        item = existing.items.get(_key(r["item"]))
        v = existing.variants.get((_key(r["item"]), _key(r["name"])))
        if item is not None and v is not None and v is existing.defaults.get(item.id):
            default_rows[item.id] = r

    def add(row, column, file, item, part=None, unit=None, now=None):
        now = getattr(row, column) if now is None else now
        if isinstance(file, Decimal):
            now, file = _stored(now, column), _stored(file, column)
        if now != file and not (down and down.untouched(row.id, column, file)):
            out.append(Difference(row, column, now, file, item, part, unit, typed=bool(down) and down.untouched(row.id, column, now)))

    def add_stock(item, file):
        now, file = _stored((stock or {}).get(item.id, item.current_stock), "current_stock"), _stored(file, "current_stock")
        if down is None or down.said(item.id, "current_stock") is None:
            return add(item, "current_stock", file, item.name, unit=item.unit, now=now)
        becomes = stock_typed(down, item.id, file, now, item.id in (stock or {}))
        if becomes is None:
            return
        out.append(Difference(item, "current_stock", now, file, item.name, None, item.unit, becomes if becomes != file else None,
                              typed=down.untouched(item.id, "current_stock", now)))

    in_items = {_key(r["name"]): r for r in wb.items if _key(r["name"]) in existing.items}
    for key in dict.fromkeys([*in_items, *(_key(r["item"]) for r in default_rows.values())]):
        item, r = existing.items[key], in_items.get(key)
        wanted: dict[str, Decimal] = {}
        if r is not None and r.get("unit_given") and _unit(r["unit"]) != _unit(item.unit):
            where = f"Sheet '{wb.sheet_names.get('items', 'items')}' {'row' if en else 'baris'} {r['row']}"
            wb.warnings.append(Remark(_other_unit(where, item, r["unit"], lang), _place(0, "items", r["row"])))
        elif r is not None:
            if r["quantity"] is not None:
                wanted["current_stock"] = Decimal(r["quantity"])
            for f in ("sell_price", "cost_price", "reorder_threshold"):
                if r[f] is None:        # left empty: stays
                    continue
                if r[f] > 0:
                    wanted[f] = r[f]
                elif _norm(r["raw"].get(f)) and getattr(item, f) > 0 and not (down and down.untouched(item.id, f, r[f])):
                    if f == "reorder_threshold":
                        wanted[f] = r[f]
                    else:       # the template itself puts 0 where there is no price
                        now = f"{item.name}: {FIELDS[lang][f]} {_said(f, getattr(item, f), lang)}"
                        wb.notes.append(f"{now} stays, the file says 0" if en else f"{now} tetap, di berkas 0")
        if item.id in default_rows:
            for f in ("sell_price", "cost_price"):
                if (v := _num(default_rows[item.id][f], "price")) is not None:
                    wanted[f] = v
        for f in ("sell_price", "cost_price", "current_stock", "reorder_threshold"):
            if f == "current_stock" and f in wanted:
                add_stock(item, wanted[f])
            elif f in wanted:
                add(item, f, wanted[f], item.name, unit=item.unit if f == "reorder_threshold" else None)

    for r in wb.variants:
        item = existing.items.get(_key(r["item"]))
        if item is None:
            continue
        v, default = existing.variants.get((_key(r["item"]), _key(r["name"]))), existing.defaults.get(item.id)
        if v is not None:
            for f in ("sell_price", "cost_price"):
                if v is not default and (value := _num(r[f], "price")) is not None:
                    add(v, f, value, item.name, v.name)
            if _norm(r.get("sku")):
                add(v, "sku", _norm(r["sku"]), item.name, v.name, now=v.sku or "")
        if _yes(r.get("is_default")) and default is not None and v is not default:
            name = v.name if v is not None else _norm(r["name"])
            if not (down and down.untouched(item.id, "default_size", name)):
                out.append(Difference(item, "default_size", default.name, _norm(r["name"]), item.name,
                                      typed=bool(down) and down.untouched(item.id, "default_size", default.name)))

    for r in wb.modifiers:
        m = existing.modifiers.get((_key(r["item"]), _key(r["group"]), _key(r["name"])))
        if m is None:
            continue
        item, group = existing.items[_key(r["item"])], existing.groups[_key(r["item"]), _key(r["group"])]
        part = f"{group.name}: {m.name}"
        if (value := _num(r["price_delta"], "price")) is not None:
            add(m, "price_delta", value, item.name, part)
        if r["is_default"] is not None:         # None: the file has no such column
            add(m, "is_default", _yes(r["is_default"]), item.name, part)
        add(m, "is_active", True, item.name, part)

    order = {name: n for n, name in reversed(list(enumerate(d.item for d in out)))}
    out.sort(key=lambda d: order[d.item])       # all of one dish together

    for r in wb.conversions:
        f, t = existing.uom(r["from"]), existing.uom(r["to"])
        there = existing.factors.get((f.id, t.id)) if f and t else None
        if there is not None:
            add(there, "factor", _num(r["factor"], "quantity"), f"1 {f.code}", unit=t.code)
    return out


def stock_typed(down: Download, item_id: uuid.UUID, file: Decimal, now: Decimal, looked: bool = False) -> Decimal | None:
    """What the stock becomes by the count in a downloaded file, with what was sold and came in
    since. None: nobody typed it, or it is that already. The dashboard and the bot both ask here."""
    becomes = max(file + _moved_by_trade(down, item_id, now, looked), Decimal(0))
    return None if file == now or becomes == now or down.untouched(item_id, "current_stock", file) else becomes


def _moved_by_trade(down: Download, item_id: uuid.UUID, now: Decimal, looked: bool) -> Decimal:
    """What was sold, thrown away or received between the download and `now`. A count is
    none of these: it says what there is, not what went. `looked`: `now` is what the owner saw."""
    _, counted, trade = down.moved.get(item_id, (0, False, Decimal(0)))
    if not counted and str(item_id) in down.stock:
        return now - Decimal(down.stock[str(item_id)])
    return trade - (down.later[item_id][2] if looked and item_id in down.later else 0)


@dataclass
class RecipeChange:
    """One ingredient of one size. `quantity` 0: it goes out. `line`: what is there now."""
    row: dict
    item: str
    size: str | None
    ingredient: str
    variant: ItemVariant | None
    component: Item | None
    line: RecipeLine | None
    quantity: Decimal
    uom: Uom | None
    before: dict | None
    after: dict | None

    def shown(self) -> dict:
        return {"item": self.item, "size": self.size, "ingredient": self.ingredient, "before": self.before, "after": self.after}


def compare_recipes(wb: Workbook, existing: Existing, *, lang: str = "id", notes: list[str] | None = None) -> list[RecipeChange]:
    """The ingredients that are not yet as the file says."""
    codes = {u.id: u.code for u in existing.uoms.values()}
    sizes: dict[uuid.UUID, int] = {}
    for v in existing.variants.values():
        sizes[v.item_id] = sizes.get(v.item_id, 0) + v.is_active
    out = []
    for r in wb.recipes:
        item, component = existing.items.get(_key(r["item"])), existing.items.get(_key(r["component"]))
        size = _norm(r["variant"]) or ("Regular" if lang == "en" else catalog.DEFAULT_VARIANT_NAME)
        variant = existing.variant(item, size) if item is not None else None
        line = existing.lines.get(variant.id, {}).get(component.id) if variant is not None and component is not None else None
        there = line is not None and line.is_active
        quantity = _num(r["quantity"], "quantity").quantize(QTY, rounding=ROUND_HALF_UP)
        uom = existing.uom(r["uom"]) if _norm(r["uom"]) else None
        own = component.uom_id if component is not None else None
        if there and not _norm(r["uom"]):           # left out: stays
            uom = next((u for u in existing.uoms.values() if u.id == line.uom_id), None)
        # A line without a unit is in the ingredient's own.
        same_unit = there and (uom.id if uom else own) == (line.uom_id or own)
        if there and line.quantity == quantity and same_unit:
            continue
        if wb.download and variant is not None and component is not None:
            said = wb.download.recipes.get(str(variant.id), {}).get(str(component.id))
            if said and Decimal(said[0]) == quantity and (not _norm(r["uom"]) or uom is not None and uom is existing.uom(said[1])):
                continue        # nobody touched this line since the download, so the recipe in the café is the newer one
        name = item.name if item is not None else _norm(r["item"])
        ingredient = component.name if component is not None else _norm(r["component"])
        shown_size = (variant.name if variant is not None else size) if item is not None and sizes.get(item.id, 0) > 1 else None
        if not quantity and not there:
            if notes is not None:
                dish = f"{name} ({shown_size})" if shown_size else name
                notes.append(f"'{ingredient}' was not in the recipe of '{dish}'" if lang == "en" else f"'{ingredient}' memang tidak ada di resep '{dish}'")
            continue
        base = component.unit if component is not None else ""
        out.append(RecipeChange(
            r, name, shown_size, ingredient, variant, component, line, quantity, uom,
            {"quantity": f"{line.quantity.normalize():f}", "unit": codes.get(line.uom_id, base)} if there else None,
            {"quantity": f"{quantity.normalize():f}", "unit": uom.code if uom else _norm(r["uom"]) or base} if quantity else None))
    return out


def _still_in(wb: Workbook, existing: Existing, added: set[uuid.UUID], lang: str) -> None:
    """Left out stays, but that is said by name: who types a new milk over the old one
    has both in the recipe. A doubt where the file `added` an ingredient, else a note."""
    en = lang == "en"
    names = {i.id: i.name for i in existing.items.values()}
    sizes: dict[uuid.UUID, int] = {}
    for v in existing.variants.values():
        sizes[v.item_id] = sizes.get(v.item_id, 0) + v.is_active
    said: dict[uuid.UUID, tuple[ItemVariant, int, set]] = {}
    for r in wb.recipes:
        variant = existing.variant(existing.items[_key(r["item"])], _norm(r["variant"]) or catalog.DEFAULT_VARIANT_NAME)
        said.setdefault(variant.id, (variant, r["row"], set()))[2].add(existing.items[_key(r["component"])].id)
    for variant, row, in_file in said.values():
        left = [names[i] for i, l in existing.lines.get(variant.id, {}).items() if l.is_active and i not in in_file and i in names
                and (wb.download is None or str(i) in wb.download.recipes.get(str(variant.id), {}))]      # added in the app after the download: nobody left it out
        if not left:
            continue
        dish = names[variant.item_id] + (f" ({variant.name})" if sizes[variant.item_id] > 1 else "")
        which = f" {'and' if en else 'dan'} ".join([*([", ".join(left[:-1])] if left[1:] else []), left[-1]])
        it = "it" if len(left) == 1 else "them"
        text_ = (f"'{dish}' still uses {which}, not in the file. To take {it} out, put {it} in the Recipes sheet with quantity 0 and import again" if en else
                 f"'{dish}' masih memakai {which}, yang tidak ada di berkas. Mau dikeluarkan? Tulis di sheet Resep dengan jumlah 0, lalu impor lagi")
        if variant.id in added:
            wb.warnings.append(Remark(text_, _place(0, "recipes", row)))
        else:
            wb.notes.append(text_)


def _worth_showing(changes: list[RecipeChange], existing: Existing) -> list[dict]:
    """Those of a dish that had a recipe already: a whole new menu is only counted."""
    had = {v for v, lines in existing.lines.items() if any(l.is_active for l in lines.values())}
    return [c.shown() for c in changes if c.variant is not None and c.variant.id in had]


# ── apply ───────────────────────────────────────────────────────────────────

async def apply_catalog_workbook(
    session: AsyncSession, business: Business, wb: Workbook, *, existing: Existing | None = None,
    differences: list[Difference] | None = None, keep: bool = False, since: datetime | None = None,
) -> dict:
    """Write everything, in dependency order, in the caller's transaction. What
    touches items that are already sold is collected and written last.

    `differences` are taken over, or with `keep` left as they are in the café.
    `since`: when the owner looked at them. What was sold after that comes off the
    count in the file, and a number somebody else changed after that raises `NumbersDiffer`."""
    en = getattr(business, "language_preference", "id") == "en"
    lang = "en" if en else "id"
    existing = existing or await load_existing(session)
    if differences is None:
        differences = compare_numbers(wb, existing, lang=lang)
    take = [] if keep else differences
    counts = {"uoms": 0, "conversions": 0, "items_created": 0, "items_updated": 0,
              "variants": 0, "modifier_groups": 0, "modifiers": 0, "recipe_lines": len(wb.recipes)}
    made = {"items": 0, "variants": 0, "modifiers": 0}
    fields: dict[uuid.UUID, dict] = {}         # new values by row, of whatever kind
    for d in take:
        fields.setdefault(d.row.id, {})[d.column] = d.file
    recipes_before = _worth_showing(compare_recipes(wb, existing, lang=lang), existing)
    brought: dict[str, object] = {}         # what is new, as the file says it

    def bring(row_id, **said) -> None:
        brought.update({catalog_download.key(row_id, column): catalog_download.plain(v) for column, v in said.items() if v is not None})

    # 1. Units, then conversions.
    for r in wb.uoms:
        code = _norm(r["code"])
        if existing.uom(code) is None:
            existing.uoms[_key(code)] = await units.create_uom(session, business.id, code=code, name=_norm(r["name"]) or code)
            counts["uoms"] += 1
    if any(existing.uom(r[side]) is None for r in wb.conversions for side in ("from", "to")):
        existing.uoms |= await units.ensure_standard_uoms(session, business.id)
    for r in wb.conversions:
        f, t = existing.uom(r["from"]), existing.uom(r["to"])
        there = existing.factors.get((f.id, t.id))
        if there is None:
            there = await units.create_conversion(session, business.id, from_uom=f, to_uom=t, factor=_num(r["factor"], "quantity"))
            existing.factors[f.id, t.id] = there
            existing.factors.setdefault((t.id, f.id), there)
            bring(there.id, factor=_stored(_num(r["factor"], "quantity"), "factor"))
            counts["conversions"] += 1
        elif there.id in fields:
            there.factor = fields[there.id]["factor"]
            back = existing.factors.get((t.id, f.id))
            if back is not None:
                back.factor = _stored(1 / there.factor, "factor")
        elif there.factor == _stored(_num(r["factor"], "quantity"), "factor"):
            told = Remark(f"Conversion {f.code}→{t.code} already exists, skipped" if en else f"Konversi {f.code}→{t.code} sudah ada, dilewati",
                          _place(2, "conversions", r["row"]))
            wb.warnings.append(told)
            wb.notes.append(told)

    # 2. Items that are new; of the others only the doubts about a changed count are asked for.
    file_rows = {_key(r["name"]): r for r in wb.items}
    new = {k: r for k, r in file_rows.items() if k not in existing.items}
    recounted = []
    for k, r in file_rows.items():
        changed = fields.get(existing.items[k].id, {}) if k in existing.items else {}
        cells = {f: r["raw"].get(f) for f, column in (("quantity", "current_stock"), ("reorder_threshold", "reorder_threshold")) if k in new or column in changed}
        if cells:
            uom = existing.uom(r["unit"])
            recounted.append({
                "name": r["name"] if k in new else existing.items[k].name, "quantity": r["quantity"], "unit": r["unit"], "cost_price": r["cost_price"] or Decimal(0),
                "sell_price": r["sell_price"] or Decimal(0), "reorder_threshold": r["reorder_threshold"] or Decimal(0), "uom_id": uom.id if uom else None,
                "row": r["row"], "at": r["at"], "counts": cells})
    if recounted:
        _, result = await plan_stock_template(session, business, recounted)
        wb.warnings += result["warnings"]
    fresh: set[uuid.UUID] = set()
    if new:
        for i in (await session.execute(select(Item).order_by(Item.created_at, Item.id))).scalars():
            if _key(i.name) not in existing.items:
                existing.items[_key(i.name)] = i
                fresh.add(i.id)
        for v in (await session.execute(select(ItemVariant).where(ItemVariant.item_id.in_(fresh), ItemVariant.is_default.is_(True)))).scalars():
            existing.defaults[v.item_id] = v
        for k in new:
            v = existing.defaults[existing.items[k].id]
            existing.variants[k, _key(v.name)] = v
            r = new[k]
            bring(existing.items[k].id, current_stock=_stored(r["quantity"], "current_stock"),
                  **{f: _stored(r[f], f) for f in ("sell_price", "cost_price", "reorder_threshold")})
    counts["items_created"], counts["items_updated"] = len(new), len(file_rows) - len(new)
    made["items"] = len(new)

    # 3. Sizes: the new ones. The default one's prices are the item's prices.
    # What is new is not looked up again and goes to the database in one go: a question
    # for every row of a big menu took longer than the page waits.
    for key in {_key(r["item"]) for r in (*wb.variants, *wb.recipes)}:
        item = existing.items[key]
        if item.id not in existing.defaults:        # an item from before sizes existed
            v = existing.defaults[item.id] = await catalog.ensure_default_variant(session, item, default_name="Regular" if en else catalog.DEFAULT_VARIANT_NAME)
            existing.variants[key, _key(v.name)] = v
    switched: dict[uuid.UUID, ItemVariant] = {}
    sizes, groups, choices, lines_new = [], [], [], []
    for r in wb.variants:
        item, name = existing.items[_key(r["item"])], _norm(r["name"])
        variant = existing.variants.get((_key(r["item"]), _key(name)))
        sell, cost = _num(r["sell_price"], "price"), _num(r["cost_price"], "price")
        if variant is None:
            variant = ItemVariant(
                id=uuid.uuid4(), business_id=business.id, item_id=item.id, name=name,
                sell_price=sell if sell is not None else fields.get(item.id, {}).get("sell_price", item.sell_price),
                cost_price=cost if cost is not None else Decimal(0), sku=_norm(r.get("sku")) or None, is_default=False, is_active=True)
            sizes.append(variant)
            bring(variant.id, sell_price=_stored(variant.sell_price, "sell_price"), cost_price=_stored(variant.cost_price, "cost_price"), sku=variant.sku or "")
            existing.variants[_key(r["item"]), _key(name)] = variant
            made["variants"] += 1
        elif item.id in fresh:                      # the size every new item starts with
            own = {k: v for k, v in (("sell_price", sell), ("cost_price", cost)) if v is not None}
            fields.setdefault(item.id, {}).update(own)
            bring(item.id, **{k: _stored(v, k) for k, v in own.items()})
            if _norm(r.get("sku")):
                fields.setdefault(variant.id, {})["sku"] = _norm(r["sku"])
        if _yes(r.get("is_default")) and variant is not existing.defaults[item.id] and (item.id in fresh or "default_size" in fields.get(item.id, {})):
            switched[item.id] = variant
        counts["variants"] += 1

    # 4. Questions at the till and their choices: the new ones.
    added, told_rules = set(), set()
    for r in wb.modifiers:
        item, where = existing.items[_key(r["item"])], (_key(r["item"]), _key(r["group"]))
        group, sel = existing.groups.get(where), _lower(r["selection"])
        if group is None:
            selection = "multi" if sel in MULTI else "single"
            required, least, most = catalog._normalise_group_rules(selection, _yes(r["is_required"]), 0, None)
            group = existing.groups[where] = ModifierGroup(
                id=uuid.uuid4(), business_id=business.id, item_id=item.id, name=_norm(r["group"]), selection=selection,
                is_required=required, min_select=least, max_select=most, is_active=True)
            groups.append(group)
            counts["modifier_groups"] += 1
            told_rules.add(where)
        elif where not in told_rules and (sel and (sel in MULTI) != (group.selection == "multi")
                                          or _norm(r["is_required"]) and _yes(r["is_required"]) != group.is_required):
            told_rules.add(where)
            wb.notes.append(f"'{group.name}' of '{item.name}': type and required are not changed by an import" if en else
                            f"'{group.name}' di '{item.name}': jenis dan wajib tidak diubah lewat impor")
        there = existing.modifiers.get((*where, _key(r["name"])))
        default = _yes(r["is_default"])
        if there is None:
            if default and group.selection == "single" and any(
                    m.group_id == group.id and m.is_default and fields.get(m.id, {}).get("is_default", True)
                    for m in existing.modifiers.values() if m.id not in added):
                default = False                     # a choice of one has one default, and nobody asked to change it
            there = existing.modifiers[(*where, _key(r["name"]))] = Modifier(
                id=uuid.uuid4(), business_id=business.id, group_id=group.id, name=_norm(r["name"]),
                price_delta=_num(r["price_delta"], "price") or Decimal(0), is_default=default, is_active=True)
            choices.append(there)
            bring(there.id, price_delta=_stored(there.price_delta, "price_delta"), is_default=_yes(r["is_default"]), is_active=True)
            added.add(there.id)
            made["modifiers"] += 1
        elif group.selection == "single" and fields.get(there.id, {}).get("is_default"):
            for other in existing.modifiers.values():
                if other.group_id == group.id and other is not there and other.is_default and "is_default" not in fields.get(other.id, {}):
                    fields.setdefault(other.id, {})["is_default"] = False
        counts["modifiers"] += 1
    await session.flush()
    await _insert(session, ItemVariant, sizes, "id", "business_id", "item_id", "name", "sku", "sell_price", "cost_price", "is_default", "is_active")
    await _insert(session, ModifierGroup, groups, "id", "business_id", "item_id", "name", "selection", "is_required", "min_select", "max_select", "is_active")
    await _insert(session, Modifier, choices, "id", "business_id", "group_id", "name", "price_delta", "is_default", "is_active")

    # 5. Recipes, keyed on the size.
    changes = compare_recipes(wb, existing, lang=lang, notes=wb.notes)
    linked: dict[uuid.UUID, uuid.UUID] = {}
    factors = {pair: c.factor if (c.from_uom_id, c.to_uom_id) == pair else 1 / c.factor for pair, c in existing.factors.items()}
    lost = {}
    if entered := {c.variant.id for c in changes if c.line is not None}:
        await keep_entry_order(session, RecipeLine, RecipeLine.variant_id.in_(entered), each=(RecipeLine.variant_id,))
    for c in changes:
        lines = existing.lines.setdefault(c.variant.id, {})
        if not c.quantity:
            c.line.is_active = False
            c.line.updated_at = datetime.now(timezone.utc)
            lost[c.variant.id] = c
            continue
        uom_id = c.uom.id if c.uom else None
        if c.line is None:
            line = lines[c.component.id] = RecipeLine(
                id=uuid.uuid4(), business_id=business.id, variant_id=c.variant.id, component_item_id=c.component.id, quantity=c.quantity, uom_id=uom_id, is_active=True, created_at=_tick())
            lines_new.append(line)
        else:
            c.line.quantity, c.line.uom_id, c.line.is_active = c.quantity, uom_id, True
            c.line.updated_at = datetime.now(timezone.utc)
        own = c.component.uom_id
        if own is None and uom_id is not None and (known := existing.uom(c.component.unit)):
            own = linked[c.component.id] = known.id     # without it the till cannot reckon with this recipe
        if uom_id is not None and (own is None or uom_id != own and convert(factors, c.quantity, uom_id, own) is None):
            where = f"Sheet '{wb.sheet_names.get('recipes', 'recipes')}' {'row' if en else 'baris'} {c.row['row']}"
            wb.warnings.append(Remark(
                f"{where}: '{c.ingredient}' is counted in {c.component.unit}, and {c.uom.code} cannot be converted to that. '{c.item}' cannot be sold like this. "
                f"Use another unit, or add the conversion to the Conversions sheet" if en else
                f"{where}: '{c.ingredient}' dihitung per {c.component.unit}, dan {c.uom.code} tidak bisa dihitung ke situ. '{c.item}' tidak bisa dijual begini. "
                f"Ganti satuannya, atau isi sheet Konversi", _place(0, "recipes", c.row["row"])))
    _still_in(wb, existing, {c.variant.id for c in changes if c.before is None}, lang)
    for variant_id, c in lost.items():
        if not any(l.is_active for l in existing.lines[variant_id].values()):
            dish = f"{c.item} ({c.size})" if c.size else c.item
            wb.warnings.append(Remark(
                f"'{dish}' has no recipe any more. A sale no longer takes ingredients, it takes the stock of '{c.item}' itself" if en else
                f"'{dish}' sekarang tanpa resep. Kalau terjual, bahan tidak berkurang lagi, yang berkurang stok '{c.item}' sendiri"))
    await session.flush()
    await _insert(session, RecipeLine, lines_new, "id", "business_id", "variant_id", "component_item_id", "quantity", "uom_id", "is_active", "created_at")

    # 6. Last: from here on the tills wait.
    await _write_numbers(session, existing, file_rows, take, fields, switched, linked, recipes_before, since, lang)
    if wb.download:
        bring_lines: dict[str, dict] = {}
        for c in changes:
            bring_lines.setdefault(str(c.variant.id), {})[str(c.component.id)] = [f"{c.quantity:f}", c.uom.code if c.uom else c.component.unit]
        for d in take:
            bring(d.row.id, **{d.column: d.file})
        catalog_download.remember(session, business.id, wb.download, brought, bring_lines)
    told = twins_told(existing, lang, wb)
    wb.notes += told["items"] + told["recipes"]
    changed = {**{f"{k}_new": n for k, n in made.items()},
               "items": len({d.row.id for d in take if isinstance(d.row, Item)}),
               "variants": len({d.row.id for d in take if isinstance(d.row, ItemVariant)}),
               "modifiers": len({d.row.id for d in take if isinstance(d.row, Modifier)}),
               "uoms": counts["uoms"], "conversions": counts["conversions"] + sum(isinstance(d.row, UomConversion) for d in take), "recipe_lines": len(changes)}
    return {"saved": True, **counts, "rows": wb.row_count(), "warnings": in_order(wb.warnings, lang), "notes": wb.notes,
            "changed": changed, "recipes": recipes_before, "kept": len(differences) if keep else 0,
            "new_items": [r["name"] for r in new.values()][:4], "numbers": [d.shown() for d in take]}


async def _insert(session: AsyncSession, model, new: list, *columns: str) -> None:
    if new:
        await insert_rows(session, model, [{c: getattr(row, c) for c in columns} for row in new])


async def _write_numbers(session, existing, file_rows, take, fields, switched, linked, recipes, since, lang) -> None:
    """The numbers of what was there already. The rows are held first and read again:
    a price that somebody changed since the owner looked is asked about once more,
    and what was sold since comes off the new count."""
    items = {i.id: i for i in existing.items.values()}
    moves = {d.row.id: (d.file if d.becomes is None else d.becomes) - d.now for d in take if d.column == "current_stock"}
    ids = {i for i in (*fields, *linked, *switched) if i in items}

    async def hold(model, wanted) -> dict:
        if not wanted:
            return {}
        return {row.id: row for row in (await session.execute(
            select(model).where(model.id.in_(wanted)).order_by(model.id).with_for_update(key_share=True).execution_options(populate_existing=True))).scalars()}

    held = await hold(Item, ids)
    variants = {v.id: v for v in existing.variants.values()}
    sizes = await hold(ItemVariant, {i for i in fields if i in variants} | {v.id for i, v in switched.items()} | {existing.defaults[i].id for i in switched})
    choices = await hold(Modifier, {m.id for m in existing.modifiers.values() if m.id in fields})
    if since is not None:
        counted = await _moved_since(session, list(moves), since) if moves else {}
        rows = {**held, **sizes, **choices}
        gone = [d for d in take if d.row.id in rows and hasattr(d.row, d.column) and (
            counted.get(d.row.id, (0, False))[1] if d.column == "current_stock" else (getattr(rows[d.row.id], d.column) or "") != (d.now or ""))]
        if gone:
            for d in gone:
                d.now, d.typed = getattr(rows[d.row.id], d.column) or d.now, False
            raise NumbersDiffer([d for d in take if d.now != d.file], recipes, await _clock(session), lang, again=True)

    def new_sizes(which: list[dict]):
        table = ItemVariant.__table__
        new = as_rows(ItemVariant, which).subquery()
        return update(table).where(table.c.id == new.c.id).values(
            {c: new.c[c] for c in ("sell_price", "cost_price", "sku", "is_default")} | {"updated_at": func.now()})

    def row_of(v: ItemVariant, **more) -> dict:
        return {"id": v.id} | {c: more.get(c, getattr(v, c)) for c in ("sell_price", "cost_price", "sku", "is_default")}

    if sizes:
        off, rest = [], {v.id: row_of(v, **fields.get(v.id, {})) for v in sizes.values()}
        for item_id, variant in switched.items():
            before = existing.defaults[item_id]
            off.append(rest[before.id] | {k: v for k, v in fields.get(item_id, {}).items() if k in ("sell_price", "cost_price")} | {"is_default": False})
            del rest[before.id]
            rest[variant.id]["is_default"] = True
            fields.setdefault(item_id, {}).update({c: rest[variant.id][c] for c in ("sell_price", "cost_price")})
        for which in (off, list(rest.values())):       # never two defaults at once: the database allows one
            if which:
                await session.execute(new_sizes(which))
    if choices:
        table, columns = Modifier.__table__, ("price_delta", "is_default", "is_active")
        new = as_rows(Modifier, [{"id": m.id} | {c: fields[m.id].get(c, getattr(m, c)) for c in columns} for m in choices.values()]).subquery()
        await session.execute(update(table).where(table.c.id == new.c.id).values({c: new.c[c] for c in columns} | {"updated_at": func.now()}))

    changes = []
    for item_id, item in held.items():
        r = file_rows.get(_key(item.name))
        write = {c: v for c, v in fields.get(item_id, {}).items() if c in ("sell_price", "cost_price", "reorder_threshold")}
        if item_id in linked:
            write["uom_id"] = linked[item_id]
        move = moves.get(item_id)
        changes.append(StockChange(
            item, count=max(item.current_stock + move, Decimal(0)) if move is not None else None,
            unit_cost=r["cost_price"] if r is not None and move is not None and (r["cost_price"] or 0) > 0 and _stored(r["cost_price"], "cost_price") == write.get("cost_price", item.cost_price) else None,
            fields=write))
    await write_counts(session, changes)
    done = {c.item.id: c for c in changes}
    for d in take:
        if d.column == "current_stock":         # as it went: a sale while the owner looked is in both
            d.now, d.becomes = done[d.row.id].old, done[d.row.id].new


async def _clock(session: AsyncSession) -> datetime:
    return (await session.execute(text("select clock_timestamp()"))).scalar_one()


async def _moved_since(session: AsyncSession, item_ids: list[uuid.UUID], since: datetime) -> dict[uuid.UUID, tuple[Decimal, bool, Decimal]]:
    """By item: how much its stock moved after `since`, whether somebody counted it, and how much of it was no count."""
    count = StockMovement.reason.in_(("opname", "correction"))
    return {i: (moved, counted, trade) for i, moved, counted, trade in (await session.execute(
        select(StockMovement.item_id, func.sum(StockMovement.qty_delta), func.bool_or(count), func.coalesce(func.sum(StockMovement.qty_delta).filter(~count), 0))
        .where(StockMovement.item_id.in_(item_ids), StockMovement.created_at > since).group_by(StockMovement.item_id))).all()}


async def _use_download(session: AsyncSession, business: Business, down: Download | None, now: datetime) -> Download | None:
    """Of this café and from a time that can be right, or it is as if there were none."""
    if down is None or down.cafe != str(business.id) or not business.created_at <= down.at <= now:
        return None
    await catalog_download.add_earlier(session, business.id, down)
    return down


def _counts_typed(down: Download, rows: list[dict], items: dict[str, Item]) -> list[uuid.UUID]:
    return [i.id for r in rows if (i := items.get(_key(r["name"]))) is not None and r["quantity"] is not None
            and not down.untouched(i.id, "current_stock", _stored(r["quantity"], "current_stock"))]


async def count_from_download(session: AsyncSession, business: Business, rows: list[dict], warnings: list[str], down: Download) -> dict | None:
    """The bot's side of it: a downloaded menu sent as a stock Excel (`parse_stock_template`).
    Only a stock that was typed changes, by the same rule as in the dashboard; there it is
    asked first, here it is said afterwards. The prices stay as with every file sent to the
    bot, and `prices_kept` names the typed ones. None: the file has no time that can be used."""
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    await one_at_a_time(session, "import", business.id)
    down = await _use_download(session, business, down, await _clock(session))
    if down is None:
        return None
    items: dict[str, Item] = {}
    for i in (await session.execute(select(Item).order_by(Item.created_at, Item.id))).scalars():
        items.setdefault(_key(i.name), i)
    if typed := _counts_typed(down, rows, items):       # held: what is sold from here on waits, and comes off the new count
        await session.execute(select(Item).where(Item.id.in_(typed)).order_by(Item.id).with_for_update(key_share=True).execution_options(populate_existing=True))
        down.moved = await _moved_since(session, typed, down.at)

    apply, kept, said, moved, quiet = [], [], {}, False, set()
    for r in rows:
        item = items.get(_key(r["name"]))
        if item is None:                # new: taken as it is
            apply.append(r)
            continue
        numbers = {f: _stored(r[f], f) for f in ("sell_price", "cost_price", "reorder_threshold")}
        kept += [(item, f, getattr(item, f), v) for f, v in numbers.items() if v > 0 and v != getattr(item, f) and not down.untouched(item.id, f, v)]
        if all(down.untouched(item.id, f, numbers[f]) for f in ("sell_price", "cost_price")):
            quiet.add(r["row"])
        if r["quantity"] is None:
            continue
        file = _stored(r["quantity"], "current_stock")
        becomes = stock_typed(down, item.id, file, item.current_stock) if down.said(item.id, "current_stock") is not None else file if file != item.current_stock else None
        if becomes is None:
            continue
        if r["unit_given"] and _unit(r["unit"]) != _unit(item.unit):
            warnings.append(Remark(_other_unit(r["at"], item, r["unit"], lang), (0, 0, r["row"])))
            continue
        moved = moved or becomes != file
        said[catalog_download.key(item.id, "current_stock")] = catalog_download.plain(file)
        apply.append(r | {"name": item.name, "quantity": becomes, "counts": {k: v for k, v in r["counts"].items() if k == "quantity"}})
    # A price that nobody typed is not doubted either.
    warnings[:] = [w for w in warnings if not (getattr(w, "place", ())[:1] == (1,) and w.place[2] in quiet)]

    changes, result = await plan_stock_template(session, business, apply)
    for c in changes:
        c.fields = {}
        if c.unit_cost is not None and _stored(c.unit_cost, "cost_price") != c.item.cost_price:
            c.unit_cost = None          # a cost that is not taken is not what this stock cost
    await write_counts(session, changes)
    if result["items_created"]:
        names = {r["name"]: r for r in reversed(apply)}
        for i in (await session.execute(select(Item).where(Item.name.in_(result["items_created"])))).scalars():
            if i.name in names and _key(i.name) not in items:
                r = names[i.name]
                said |= {catalog_download.key(i.id, f): catalog_download.plain(_stored(r[k] or 0, f)) for f, k in (
                    ("current_stock", "quantity"), ("sell_price", "sell_price"), ("cost_price", "cost_price"), ("reorder_threshold", "reorder_threshold"))}
    catalog_download.remember(session, business.id, down, said, {})
    return result | {"prices_kept": kept, "counted": [(c.item, c.old, c.new) for c in changes], "traded": moved}


async def import_catalog(session: AsyncSession, business: Business, data: bytes, *, numbers: str = "file", seen: str = "") -> dict:
    """parse → validate → compare → apply. Raises StockTemplateError (file/structure),
    CatalogImportInvalid (row errors) or NumbersDiffer BEFORE anything is written.

    `numbers`: when the file has other numbers than the café, "ask" which count,
    "keep" the café's own, or take those of the "file". `seen` (from NumbersDiffer)
    says which differences the owner agreed to: with other ones they are asked again."""
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    wb = await read_alone(parse_catalog_workbook, data, lang=lang)
    await one_at_a_time(session, "import", business.id)     # a second one checks against what the first one made
    existing = await load_existing(session)
    now = await _clock(session)
    wb.download = await _use_download(session, business, wb.download, now)
    if wb.download and (typed := _counts_typed(wb.download, wb.items, existing.items)):
        wb.download.moved = await _moved_since(session, typed, wb.download.at)
    errors = validate_catalog_workbook(wb, existing, lang=lang, keep=numbers == "keep")
    if errors:
        raise CatalogImportInvalid(errors)

    since, stock, agreed = None, {}, numbers == "file" and not seen
    if numbers == "file" and seen:
        try:
            since = datetime.fromisoformat(seen.split("~")[0])
        except ValueError:
            since = now
        ids = {existing.items[_key(r["name"])].id: existing.items[_key(r["name"])] for r in wb.items if _key(r["name"]) in existing.items}
        # The stock the owner saw: what was sold after that is no difference.
        later = await _moved_since(session, list(ids), since)
        stock = {i: ids[i].current_stock - moved for i, (moved, counted, _) in later.items() if not counted}
        if wb.download:
            wb.download.later = later
    differences = compare_numbers(wb, existing, stock, lang=lang)
    if differences and numbers != "keep" and not agreed and seen.split("~")[-1] != _mark(differences):
        if stock:
            differences = compare_numbers(wb, existing, lang=lang)
        raise NumbersDiffer(differences, _worth_showing(compare_recipes(wb, existing, lang=lang), existing), now, lang, again=bool(seen))
    return await apply_catalog_workbook(session, business, wb, existing=existing, differences=differences, keep=numbers == "keep", since=since)
