"""Tests for get_low_stock formatter (U5)."""
from __future__ import annotations

from app.ai.reply_format import build_reply_spec


def test_single_low_stock_shows_threshold_and_reassures_other_stock():
    facts = {
        "at_risk_items": [
            {"name": "Matcha Powder", "current_stock": 0.8, "unit": "kg", "days_remaining": None, "reorder_threshold": 1.0, "below_reorder_threshold": True}
        ],
        "all_clear": False,
    }
    out_en = build_reply_spec("get_low_stock", facts, "what stock is running low?", "en").render("")
    assert "min. 1 kg" in out_en and "Only item running low" in out_en

    out_id = build_reply_spec("get_low_stock", facts, "stok mau habis?", "id").render("")
    assert "min. 1 kg" in out_id and "stok lainnya aman" in out_id


def test_multi_low_stock_over_ten_shows_overflow_footnote():
    risky = [
        {"name": f"Bahan {i:02d}", "current_stock": 1, "unit": "kg", "days_remaining": None, "reorder_threshold": 5, "below_reorder_threshold": True}
        for i in range(13)
    ]
    out_id = build_reply_spec("get_low_stock", {"at_risk_items": risky, "all_clear": False}, "stok menipis?", "id").render("")
    assert "Ada *13* barang" in out_id and "+3 lainnya — lihat semua di halaman Stok." in out_id
    assert "Bahan 09" in out_id and "Bahan 10" not in out_id

    out_en = build_reply_spec("get_low_stock", {"at_risk_items": risky, "all_clear": False}, "low stock?", "en").render("")
    assert "*13* items need restocking" in out_en and "+3 more — see all on the Inventory page." in out_en
