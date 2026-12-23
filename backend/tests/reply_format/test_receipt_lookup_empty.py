"""Tests for search_history (empty) formatter (U5)."""
from __future__ import annotations

from app.ai.reply_format import build_reply_spec


def test_receipt_lookup_empty_names_asked_item_and_explains_recording():
    empty = {"matches": [], "note": "none"}
    out_id = build_reply_spec("search_history", empty, "pernah beli daging sapi?", "id").render("")
    assert "*daging sapi*" in out_id and "kirim fotonya ke chat ini" in out_id

    out_en = build_reply_spec("search_history", empty, "did i ever buy caviar?", "en").render("")
    assert "*caviar*" in out_en and "send a photo of them to this chat" in out_en

    out_generic = build_reply_spec("search_history", empty, "???", "id").render("")
    assert "Belum ada nota yang cocok" in out_generic and "kirim fotonya" in out_generic
