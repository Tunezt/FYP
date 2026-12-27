"""A table is called what the staff typed: "Meja 7", "7" and "Table 7" are one
table, and a table named "Tablet 1" or "Mejane" is not "T 1" or "NE"."""
import pytest

from app.services.bills import table_key
from app.services.printing import _table_name


@pytest.mark.parametrize("typed, key, paper", [
    ("7", "7", "MEJA 7"),
    ("Meja 7", "7", "MEJA 7"),
    ("MEJA7", "7", "MEJA 7"),
    ("table 7", "7", "MEJA 7"),
    ("Meja: 7", "7", "MEJA 7"),
    ("Tablet 1", "tablet 1", "MEJA TABLET 1"),
    ("Mejane Budi", "mejane budi", "MEJA MEJANE BUDI"),
    ("  Teras   2 ", "teras 2", "MEJA TERAS 2"),
])
def test_only_the_word_itself_is_taken_off(typed, key, paper):
    assert table_key(typed) == key
    assert _table_name(typed) == paper


def test_the_word_alone_is_no_table():
    for typed in ("Meja", "table ", " ", None):
        assert table_key(typed) is None
        assert _table_name(typed) is None
