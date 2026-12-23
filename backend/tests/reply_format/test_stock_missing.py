"""Tests for stock-missing formatter (U5)."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai import composer
from app.ai.reply_format import build_reply_spec


def _biz(lang: str = "id", name: str = "Poernama"):
    return SimpleNamespace(name=name, business_type="cafe", language_preference=lang, timezone="Asia/Jakarta")


def test_stock_missing_ranks_closest_matches_first_and_shows_all_17_compactly():
    known_17 = [
        "Americano", "Biji Arabica", "Bubuk Matcha", "Cappuccino", "Croissant",
        "Cup Plastik 16oz", "Es Kopi Susu", "Gula Aren", "Kopi Arabica (cup)",
        "Matcha Latte", "Nasi Goreng Spesial", "Pisang Goreng Keju",
        "Roti Bakar Coklat", "Susu UHT", "Teh Hitam", "Teh Tarik", "Telur Ayam",
    ]
    out = build_reply_spec("get_stock", {"found": False, "query": "sirup durian", "known_items": known_17}, "stok sirup durian?", "id").render("")
    assert "*sirup durian*" in out and "Telur Ayam" in out and "halaman Stok" in out
    # With no close match, tracked items stay neatly alphabetical rather than scrambled by stray letter overlap.
    assert out.index("Americano") < out.index("Biji Arabica") < out.index("Susu UHT") < out.index("Telur Ayam")
    assert [line[2:] for line in out.splitlines() if line.startswith("- ")] == known_17

    # Near-name match past index 12 is pulled to the very front!
    known_25 = [f"Item {i:02d}" for i in range(23)] + ["Vanilla Syrup", "Caramel Syrup"]
    out_25 = build_reply_spec("get_stock", {"found": False, "query": "durian syrup", "known_items": known_25}, "durian syrup?", "en").render("")
    assert "Vanilla Syrup" in out_25 and "Caramel Syrup" in out_25
    assert "+13" not in out_25 and "see the full list on the Inventory page" in out_25


def test_empty_get_stock_without_found_flag_still_calls_generate_text():
    """Preserves test_bot_voice contract: `{"items": []}` passes through to generate_text."""
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="ok")) as g:
        out = asyncio.run(composer.compose_reply(_biz("id"), "stok gula?", "get_stock", {"items": []}))
    assert out == "ok" and g.await_count == 1
