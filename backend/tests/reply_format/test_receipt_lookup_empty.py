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


async def test_existing_receipt_history_gets_a_search_tip_instead_of_onboarding():
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, patch
    from app.ai.tools import search_history

    session = SimpleNamespace(scalar=AsyncMock(side_effect=["receipt", None]))
    with patch("app.services.rag.search_receipts", new=AsyncMock(return_value=[])):
        saved, first = [await search_history(session, SimpleNamespace(id="cafe"), {}) for _ in range(2)]
    for lang, query, tip, photo in [
        ("id", "pernah beli daging sapi?", "nama pemasok", "foto"),
        ("en", "did i ever buy caviar?", "supplier name", "photo"),
    ]:
        out = build_reply_spec("search_history", saved, query, lang).render("")
        assert tip in out and photo not in out
        assert photo in build_reply_spec("search_history", first, query, lang).render("")
