"""Tests for correct_stock and record_expense formatters (U5)."""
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


def test_correct_stock_is_locked_shows_delta_and_never_invents_warning():
    facts = {"ok": True, "item": "Gula Aren", "unit": "kg", "old_stock": 5.0, "new_stock": 3.0}
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Stok Gula Aren tersisa *3 kg*.\n⚠️ Stok sudah di bawah batas minimum.")) as g:
        reply = asyncio.run(composer.compose_reply(_biz("id"), "stok gula aren ternyata tinggal 3", "correct_stock", facts))
    g.assert_not_awaited()
    assert "⚠️" not in reply and "5 kg" in reply and "3 kg" in reply and "-2 kg" in reply
    _assert_mono_fits(reply)

    out_en = build_reply_spec("correct_stock", {**facts, "item": "Palm Sugar"}, "palm sugar is 3 kg", "en").render("")
    assert "Change" in out_en and "-2 kg" in out_en
    _assert_mono_fits(out_en)
