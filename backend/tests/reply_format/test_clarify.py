"""Tests for clarify-greeting language guard (U5)."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai import router


def test_english_clarify_never_leaks_indonesian_greeting():
    en_biz = SimpleNamespace(name="Sunbrew Cafe", business_type="cafe", language_preference="en", timezone="Asia/Jakarta")
    assert "ENGLISH" in router._classifier_system(en_biz, "hey there")
    leaked = SimpleNamespace(name="clarify", args={"reply": "Halo, ada yang bisa aku bantu?"})
    with patch("app.ai.router.force_tool_call", new=AsyncMock(return_value=leaked)):
        routed = asyncio.run(router.handle_text(None, en_biz, "hey there"))
    assert routed.intent == "clarify" and "Halo" not in routed.reply and "Try asking" in routed.reply
