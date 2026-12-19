"""Tests for stock-multi formatter (U5)."""
from __future__ import annotations

import asyncio
import re
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai import composer
from app.ai.reply_format import MONO_MAX, build_reply_spec

_FENCE_RE = re.compile(r"```([\s\S]*?)```")


def _biz(lang: str = "id", name: str = "Poernama"):
    return SimpleNamespace(name=name, business_type="cafe", language_preference=lang, timezone="Asia/Jakarta")


def _assert_mono_fits(text: str) -> None:
    for m in _FENCE_RE.finditer(text):
        for ln in m.group(1).splitlines():
            assert len(ln) <= MONO_MAX + 2, f"Mono line too wide ({len(ln)} chars): {ln!r}"


def test_stock_multi_shows_thresholds_and_locks_lead():
    stock_facts = {
        "found": True,
        "items": [
            {"name": "Biji Arabica", "current_stock": 10, "unit": "kg", "reorder_threshold": 3.0, "below_reorder_threshold": False},
            {"name": "Kopi Arabica (cup)", "current_stock": 35, "unit": "cup", "reorder_threshold": 15.0, "below_reorder_threshold": False},
        ],
    }
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Stok Biji Arabica masih *10 kg*.")) as g:
        out = asyncio.run(composer.compose_reply(_biz("id"), "stok arabica?", "get_stock", stock_facts))
    g.assert_not_awaited()
    assert out.startswith("*2 barang cocok* — semua di atas minimum:")
    assert "min. 3 kg" in out and "min. 15 cup" in out
    _assert_mono_fits(out)

    out_en = build_reply_spec("get_stock", stock_facts, "how much arabica?", "en").render("")
    assert "all above minimum" in out_en and "35 cups" in out_en and "min. 15 cups" in out_en
    _assert_mono_fits(out_en)
