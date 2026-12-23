"""Tests for draft_purchase_order formatter (U5)."""
from __future__ import annotations

from app.ai.reply_format import build_reply_spec


def test_draft_po_has_single_subtotal_localized_label_and_copy_instruction():
    facts = {
        "drafted": True,
        "po_number": 7,
        "status": "draft",
        "supplier": "Toko Supply",
        "subtotal": 825000.0,
        "lines": [
            {"item": "Biji Arabica", "quantity": 5.0, "unit": "kg", "unit_cost": 165000.0, "price_known": True},
            {"item": "Susu Oat", "quantity": 12.0, "unit": "liter", "unit_cost": 0.0, "price_known": False},
        ],
        "unknown_items": [],
    }
    out_id = build_reply_spec("draft_purchase_order", facts, "buatkan draft PO", "id").render("")
    assert "Est. subtotal" not in out_id
    assert out_id.count("825.000") == 1
    assert "Perkiraan subtotal" in out_id and "salin daftar di atas" in out_id

    out_en = build_reply_spec("draft_purchase_order", facts, "draft a PO", "en").render("")
    assert out_en.count("825,000") == 1
    assert "Forward the list above" not in out_en and "copy the list above" in out_en
    assert "Susu Oat · _harga belum ada_" in out_id and "Belum termasuk Susu Oat" in out_id
    assert "Susu Oat · _price unknown_" in out_en and "Excludes Susu Oat" in out_en
    unknown = {**facts, "lines": facts["lines"][1:], "subtotal": 0}
    out = build_reply_spec("draft_purchase_order", unknown, "draft", "en").render("")
    assert "Subtotal unavailable" in out and "Rp" not in out
