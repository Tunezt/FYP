"""Tests for localized Excel stock import warnings (U5)."""
from __future__ import annotations

from app.whatsapp.processor import stock_import_reply


def test_stock_import_reply_localizes_warnings_in_indonesian():
    facts = {"items_created": ["Teh Melati"], "items_updated": ["A", "B", "C", "D"]}
    out_id = stock_import_reply(facts, ["Row 6 empty", "row 8: negative quantity for 'Rusak' skipped"], lang="id")
    assert "Baris 6 kosong" in out_id and "Row 6" not in out_id
    assert "Baris 8: jumlah negatif untuk 'Rusak' dilewati" in out_id

    out_en = stock_import_reply(facts, ["Row 6 empty"], lang="en")
    assert "Row 6 empty" in out_en and "1 new item" in out_en
