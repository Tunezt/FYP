"""The catalogue as it is now, in the same workbook the import reads.

The owner downloads it, changes one thing and imports it again. Imported
unchanged it changes nothing: what the import would refuse, doubt or read
another way does not go in like that.
"""
from __future__ import annotations

import io
import uuid
from datetime import datetime
from decimal import Decimal

import openpyxl
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Font
from openpyxl.utils import get_column_letter

from app.services import catalog_download, units
from app.services.catalog_import import DEFAULT_NAMES, Existing, _key, _unit, twins_told

# Beside the table, in the first row: a column the import does not know is left alone.
NOTES = {
    "id": {
        "items": "Yang dihapus dari berkas tetap ada di sistem.",
        "variants": "Harga varian utama diubah di sheet Barang.",
        "recipes": "Ganti Jumlah untuk mengubah takaran. Tulis 0 untuk mengeluarkan bahan. Baris yang dihapus dari berkas tetap ada di resep.",
    },
    "en": {
        "items": "What you delete from this file stays in the system.",
        "variants": "The price of the default variant is changed in the Items sheet.",
        "recipes": "Change Quantity to change the amount. Type 0 to take an ingredient out. A row you delete from this file stays in the recipe.",
    },
}
SHEETS = {
    "id": {
        "items": ("Barang", ["Nama Barang", "Jumlah", "Satuan", "Harga Modal", "Harga Jual", "Batas Minimum"]),
        "variants": ("Varian", ["Barang", "Varian", "Harga Jual", "Harga Modal", "SKU", "Utama"]),
        "modifiers": ("Pilihan", ["Barang", "Kelompok", "Jenis", "Wajib", "Pilihan", "Tambahan Harga", "Default"]),
        "uoms": ("Satuan", ["Kode", "Nama"]),
        "conversions": ("Konversi", ["Dari", "Ke", "Faktor"]),
        "recipes": ("Resep", ["Barang", "Varian", "Bahan", "Jumlah", "Satuan"]),
    },
    "en": {
        "items": ("Items", ["Item Name", "Quantity", "Unit", "Cost Price", "Sell Price", "Min Stock"]),
        "variants": ("Variants", ["Item Name", "Variant", "Sell Price", "Cost Price", "SKU", "Default"]),
        "modifiers": ("Modifiers", ["Item Name", "Option Group", "Type", "Required", "Option", "Extra Price", "Default"]),
        "uoms": ("Units", ["Code", "Name"]),
        "conversions": ("Conversions", ["From", "To", "Factor"]),
        "recipes": ("Recipes", ["Item Name", "Variant", "Ingredient", "Quantity", "Unit"]),
    },
}


def add_note(sheet, kind: str, lang: str) -> None:
    if text := NOTES[lang].get(kind):
        cell = sheet.cell(1, len(SHEETS[lang][kind][1]) + 2, text)
        cell.font = Font(italic=True)


def _rows(have: Existing, lang: str) -> dict[str, list[list]]:
    yes, no = ("yes", "no") if lang == "en" else ("ya", "tidak")
    items = sorted(have.items.values(), key=lambda i: (i.created_at, str(i.id)))
    by_id = {i.id: i for i in items}    # not in here: a second item with a name that is already taken (`twins_told` says so)
    codes = {u.id: u.code for u in have.uoms.values()}
    sizes: dict = {}
    for v in have.variants.values():
        if v.is_active:
            sizes.setdefault(v.item_id, []).append(v)
    for mine in sizes.values():
        mine.sort(key=lambda v: not v.is_default)
    choices: dict = {}
    for (item, group, _), m in have.modifiers.items():
        g = have.groups[item, group]
        if m.is_active and g.is_active:
            choices.setdefault(g.item_id, {}).setdefault(g.id, (g, []))[1].append(m)

    out: dict[str, list[list]] = {kind: [] for kind in SHEETS[lang]}
    for i in items:
        out["items"].append([i.name, i.current_stock, i.unit, i.cost_price, i.sell_price, i.reorder_threshold])
        mine = sizes.get(i.id, [])
        for v in mine:
            if v.is_default:    # its price is the item's price, said once
                if len(mine) > 1 or _key(v.name) not in DEFAULT_NAMES or v.sku:
                    out["variants"].append([i.name, v.name, None, None, v.sku, yes])
            else:
                out["variants"].append([i.name, v.name, v.sell_price, v.cost_price, v.sku, no])
        for g, answers in sorted(choices.get(i.id, {}).values(), key=lambda x: (x[0].sort_order, x[0].name)):
            for m in answers:
                out["modifiers"].append([i.name, g.name, g.selection, yes if g.is_required else no, m.name, m.price_delta, yes if m.is_default else None])
        for v in mine:
            for line in have.lines.get(v.id, {}).values():
                component = by_id.get(line.component_item_id)
                if line.is_active and component is not None:
                    unit = codes.get(line.uom_id) or codes.get(component.uom_id)
                    out["recipes"].append([i.name, v.name, component.name, line.quantity, unit])

    standard = {code for code, _ in units.STANDARD_UOMS}
    out["uoms"] = [[u.code, u.name] for u in have.uoms.values() if _unit(u.code) not in standard]
    known = {(a, b): f for a, b, f in units.STANDARD_CONVERSIONS}
    for (a, b), c in have.factors.items():
        back = have.factors.get((b, a))
        mirrored = back is not None and (abs(back.factor * c.factor - 1) < Decimal("0.001"))
        if known.get((_unit(codes[a]), _unit(codes[b]))) == c.factor or mirrored and (c.factor, codes[a]) < (back.factor, codes[b]):
            continue
        out["conversions"].append([codes[a], codes[b], c.factor])
    return out


def _cell(value):
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    return ILLEGAL_CHARACTERS_RE.sub("", value) if isinstance(value, str) else value


def what_it_says(have: Existing, cafe: uuid.UUID, at: datetime) -> catalog_download.Download:
    """Every number that goes into the file, by the row it is of."""
    key, plain = catalog_download.key, catalog_download.plain
    codes = {u.id: u.code for u in have.uoms.values()}
    units_of = {i.id: codes.get(i.uom_id) for i in have.items.values()}
    d = catalog_download.Download(at=at, cafe=str(cafe), file=uuid.uuid4().hex)
    for i in have.items.values():
        d.values |= {key(i.id, c): plain(getattr(i, c)) for c in ("current_stock", "sell_price", "cost_price", "reorder_threshold")}
        d.stock[str(i.id)] = plain(i.current_stock)
    for v in have.variants.values():
        d.values |= {key(v.id, "sell_price"): plain(v.sell_price), key(v.id, "cost_price"): plain(v.cost_price), key(v.id, "sku"): v.sku or ""}
        if v.is_default:
            d.values[key(v.item_id, "default_size")] = v.name
        if lines := {str(c): [plain(l.quantity), codes.get(l.uom_id) or units_of[c]] for c, l in have.lines.get(v.id, {}).items() if l.is_active and c in units_of}:
            d.recipes[str(v.id)] = lines
    for m in have.modifiers.values():
        d.values |= {key(m.id, "price_delta"): plain(m.price_delta), key(m.id, "is_default"): m.is_default, key(m.id, "is_active"): m.is_active}
    d.values |= {key(c.id, "factor"): plain(c.factor) for c in have.factors.values()}
    return d


def catalog_workbook(have: Existing, *, lang: str = "id", cafe: uuid.UUID | None = None, at: datetime | None = None) -> bytes:
    """`have` as an .xlsx, with `at` in it: the time it was read from the database.
    Slow for a big menu, so not on the server's own thread."""
    told = twins_told(have, lang)
    book = openpyxl.Workbook()
    book.remove(book.active)
    for kind, rows in _rows(have, lang).items():
        name, columns = SHEETS[lang][kind]
        sheet = book.create_sheet(name)
        sheet.append(columns)
        for cell in sheet[1]:
            cell.font = Font(bold=True)
        for n, row in enumerate(rows, 2):
            for k, value in enumerate(row, 1):
                if value is not None:
                    cell = sheet.cell(n, k, _cell(value))
                    if cell.data_type == "f":       # a name that starts with "=" is no formula
                        cell.data_type = "s"
        for k, column in enumerate(columns, 1):
            longest = max([len(column), *(len(str(r[k - 1] or "")) for r in rows)])
            sheet.column_dimensions[get_column_letter(k)].width = min(longest, 40) + 3
        sheet.freeze_panes = "A2"
        add_note(sheet, kind, lang)
        for n, text in enumerate(told.get(kind, []), 2):
            sheet.cell(n, len(columns) + 2, text).font = Font(italic=True)
        if kind == "uoms" and cafe is not None and at is not None:
            for k, text in enumerate(catalog_download.pack(what_it_says(have, cafe, at)), len(columns) + 3):
                sheet.cell(1, k, text)
                sheet.column_dimensions[get_column_letter(k)].hidden = True
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()
