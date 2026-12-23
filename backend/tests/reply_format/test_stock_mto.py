"""Tests for stock-mto formatter (U5)."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai import composer
from app.ai.reply_format import build_reply_spec


def _biz(lang: str = "id", name: str = "Poernama"):
    return SimpleNamespace(name=name, business_type="cafe", language_preference=lang, timezone="Asia/Jakarta")


def test_stock_mto_is_locked_accurate_and_multilingual():
    facts = {"found": True, "items": [{"name": "Es Kopi Susu", "made_to_order": True, "servings_left": 300, "limiting_ingredient": "Susu UHT"}]}
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Es Kopi Susu sekitar ±*300* porsi.")) as g:
        out = asyncio.run(composer.compose_reply(_biz("id"), "stok es kopi susu?", "get_stock", facts))
    g.assert_not_awaited()
    assert "*±300 porsi*" in out and "Bahan pembatas: Susu UHT" in out and "sekitar ±" not in out

    out_en = build_reply_spec("get_stock", facts, "how many left?", "en").render("")
    assert "*~300 servings*" in out_en and "Limiting ingredient: Susu UHT" in out_en
    assert out_en.startswith("*~300 servings* of Es Kopi Susu")

    out_ms = build_reply_spec("get_stock", facts, "baki?", "ms").render("")
    assert "hidangan" in out_ms and "Bahan penghad" in out_ms
