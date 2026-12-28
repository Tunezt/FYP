import io
from decimal import Decimal

import pandas as pd
import pytest

from app.services.stock_import import StockTemplateError, parse_stock_template


def _xlsx(df: pd.DataFrame) -> bytes:
    buf = io.BytesIO()
    df.to_excel(buf, index=False)
    return buf.getvalue()


def test_indonesian_headers():
    data = _xlsx(
        pd.DataFrame(
            {
                "Nama Barang": ["Biji Arabica", "Gula Aren"],
                "Jumlah": [8, 5],
                "Satuan": ["kg", "kg"],
                "Harga Modal": [145000, 38000],
                "Harga Jual": [0, 0],
            }
        )
    )
    rows, warnings = parse_stock_template(data)
    assert len(rows) == 2
    assert rows[0]["name"] == "Biji Arabica"
    assert rows[0]["quantity"] == Decimal("8")
    assert rows[0]["unit"] == "kg"
    assert rows[0]["cost_price"] == Decimal("145000")
    assert warnings == []


def test_english_headers_and_defaults():
    data = _xlsx(pd.DataFrame({"Item": ["Cup 12oz"], "Qty": [200]}))
    rows, _ = parse_stock_template(data)
    assert rows[0]["unit"] == "pcs"  # default when no unit column
    assert rows[0]["sell_price"] == Decimal("0")


def test_blank_rows_skipped_and_negative_warned():
    data = _xlsx(
        pd.DataFrame(
            {"nama": ["Susu UHT", None, "Rusak"], "stok": [24, 10, -3], "satuan": ["liter", "x", "pcs"]}
        )
    )
    rows, warnings = parse_stock_template(data)
    assert [r["name"] for r in rows] == ["Susu UHT"]
    assert any("Rusak" in w for w in warnings)


@pytest.mark.parametrize("lang, says", [("id", "baris 3: dilewati, nama barangnya kosong"), ("en", "row 3: skipped, the item name is empty")])
def test_a_row_without_a_name_is_told(lang, says):
    """Its name was forgotten: it used to vanish. An empty line, or one with a formula pulled down, is nothing to tell."""
    data = _xlsx(pd.DataFrame({"nama": ["Susu UHT", None, "  ", None], "stok": [24, 10, None, 0], "satuan": ["liter", "pcs", "pcs", "pcs"], "harga jual": [0, 15000, None, 0]}))
    rows, warnings = parse_stock_template(data, lang=lang)
    assert [r["name"] for r in rows] == ["Susu UHT"] and warnings == [says]


def test_missing_required_columns_raises():
    data = _xlsx(pd.DataFrame({"kolom_aneh": ["a"], "lain": [1]}))
    with pytest.raises(StockTemplateError):
        parse_stock_template(data)


def test_not_an_excel_file_raises():
    with pytest.raises(StockTemplateError):
        parse_stock_template(b"definitely not a spreadsheet")


# ── numbers typed as text (owner's list, item 6) ─────────────────────────────

@pytest.mark.parametrize("typed,price", [
    ("12.500", "12500"), ("12,500", "12500"), ("12.500,50", "12500.50"), ("12,500.50", "12500.50"),
    ("Rp 12.500", "12500"), ("Rp12.500,-", "12500"), ("rp. 12 500", "12500"), ("12500", "12500"),
    ("1.250.000", "1250000"), ("1,250,000", "1250000"), ("12500,50", "12500.50"), ("17,5", "17.5"), (12500, "12500"),
])
def test_a_price_typed_as_text_is_read_the_way_it_was_meant(typed, price):
    rows, warnings = parse_stock_template(_xlsx(pd.DataFrame(
        {"nama": ["Kopi"], "stok": [3], "satuan": ["g"], "harga modal": [typed], "harga jual": [typed]}
    )))
    assert rows[0]["cost_price"] == rows[0]["sell_price"] == Decimal(price)
    assert warnings == [] or price == "17.5"


@pytest.mark.parametrize("typed,quantity", [("2,5", "2.5"), ("2.5", "2.5"), ("0,125", "0.125"), ("1.250.000", "1250000"), ("12500", "12500"), ("1.234,5", "1234.5")])
def test_a_quantity_typed_as_text_keeps_its_decimal(typed, quantity):
    rows, warnings = parse_stock_template(_xlsx(pd.DataFrame({"nama": ["Gula"], "stok": [typed]})))
    assert rows[0]["quantity"] == Decimal(quantity) and warnings == []


@pytest.mark.parametrize("column,typed", [("stok", "1.500"), ("stok", "sepuluh"), ("harga modal", "12.50.0"), ("harga jual", "12rb")])
def test_an_unclear_number_is_told_and_its_row_is_left_out(column, typed):
    data = {"nama": ["Gula", "Susu"], "stok": [5, 7], "harga modal": [100, 100], "harga jual": [9000, 9000]}
    data[column] = [typed, data[column][1]]
    rows, warnings = parse_stock_template(_xlsx(pd.DataFrame(data)))
    assert [r["name"] for r in rows] == ["Susu"]
    assert len(warnings) == 1 and "Gula" in warnings[0] and typed in warnings[0] and "2" in warnings[0]


def test_a_blank_count_is_not_a_count_of_zero():
    rows, _ = parse_stock_template(_xlsx(pd.DataFrame({"nama": ["Gula", "Susu"], "stok": [None, 7]})))
    assert rows[0]["quantity"] is None and rows[1]["quantity"] == Decimal(7)


def test_a_negative_count_is_told_in_the_owners_language():
    data = _xlsx(pd.DataFrame({"nama": ["Gula"], "stok": [-3]}))
    assert parse_stock_template(data) == ([], ["baris 2: jumlah negatif untuk 'Gula' dilewati"])
    assert parse_stock_template(data, lang="en")[1] == ["row 2: negative quantity for 'Gula' skipped"]


def test_a_price_that_lost_its_thousands_in_excel_is_told():
    """An English Excel turns a typed 12.500 into the number 12.5."""
    rows, warnings = parse_stock_template(_xlsx(pd.DataFrame(
        {"nama": ["Kopi", "Biji", "Gula"], "stok": [1, 1, 1], "satuan": ["cup", "kg", "g"], "harga modal": [8000, 145, 17], "harga jual": [12.5, 0, 0]}
    )))
    assert rows[0]["sell_price"] == Decimal("12.5") and rows[1]["cost_price"] == Decimal(145)
    assert len(warnings) == 2 and "Kopi" in warnings[0] and "Biji" in warnings[1]
