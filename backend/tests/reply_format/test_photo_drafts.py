"""Tests for photo draft read-backs, jargon removal, and duplicate warning (U5)."""
from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal
from types import SimpleNamespace

from app.services.receipts import duplicate_warning
from app.whatsapp.markup import to_whatsapp
from app.whatsapp.processor import _confirmation_prompt, _draft_prompt, _menu_draft_prompt


def test_menu_draft_and_duplicate_warning_survive_to_whatsapp_without_jargon():
    draft = {
        "new_products": [{"name": "Pisang Goreng", "variants": [{"name": "Standar", "price": "0", "price_written": False}]}],
        "existing": [],
        "questions": [{"name": "Pisang Goreng", "reason": "harga tidak terbaca untuk: Standar"}],
        "unit": "porsi",
        "ambiguities": [],
    }
    rendered_id = to_whatsapp(_menu_draft_prompt(draft, lang="id"), lang="id")
    assert "harga belum terbaca" in rendered_id and not rendered_id.endswith("harga")

    rendered_en = _menu_draft_prompt(draft, lang="en")
    assert "read-back" not in rendered_en.lower() and "What I read from the menu" in rendered_en

    inv = {
        "supplier_text": "Roast Supply Co", "supplier_name": "Roast Supply Co", "date": "2026-11-20",
        "total_amount": "190000",
        "matched": [{"name_read": "Palm Sugar", "item_name": "Palm Sugar", "quantity": "5", "unit_read": "kg", "item_unit": "kg", "line_total": "190000"}],
        "questions": [], "ambiguities": [],
    }
    inv_en = _draft_prompt(inv, lang="en")
    assert "read-back" not in inv_en.lower() and "What I read from the receipt" in inv_en
    inv["matched"][0].update(name_read="susu uht", item_name="Susu UHT")
    assert "susu uht → Susu UHT" in _draft_prompt(inv, lang="id")

    book_en = _confirmation_prompt({"document_type": "stock_ledger", "items": [{"name": "Sugar", "quantity": 3.0, "unit": "kg"}]}, lang="en")
    assert "read-back" not in book_en.lower() and "What I read from the stock book" in book_en and "3.0" not in book_en

    dup = SimpleNamespace(supplier="Toko Supply", occurred_at=datetime(2026, 11, 20, 4, 0, tzinfo=timezone.utc), total_amount=Decimal("684000"))
    warn_id = to_whatsapp("Header 🧾\n\n" + duplicate_warning(dup, lang="id", matched_count=3), lang="id")
    assert "> ⚠️ *Nota ini mirip nota Toko Supply 20 Nov Rp 684.000 yang sudah tersimpan.*" in warn_id
    assert "already saved" not in warn_id and "3 baris" in warn_id

    warn_en = duplicate_warning(dup, lang="en", matched_count=3)
    assert "already saved" in warn_en and "Reply *YES*" in warn_en and "3 matched lines" in warn_en
