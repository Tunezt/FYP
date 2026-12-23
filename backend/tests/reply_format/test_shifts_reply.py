"""Tests for get_shift_summary formatter (U5)."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai import composer
from app.ai.reply_format import build_reply_spec


def _biz(lang: str = "id", name: str = "Poernama"):
    return SimpleNamespace(name=name, business_type="cafe", language_preference=lang, timezone="Asia/Jakarta")


def test_shift_summary_shows_notes_balanced_count_and_overflow_past_8():
    shifts = [{"staff": "Dewi", "closed_at": "2026-12-18T14:00:00+00:00", "variance": 0.0, "notes": None} for _ in range(16)]
    shifts.append({"staff": "Sari", "closed_at": "2026-12-18T14:00:00+00:00", "variance": -5000.0, "notes": "kurang 5rb"})
    shifts.append({"staff": "Budi", "closed_at": "2026-12-17T14:00:00+00:00", "variance": -20000.0, "notes": "kembalian salah"})
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="wrong")) as g:
        out = asyncio.run(composer.compose_reply(_biz("id"), "selisih kas?", "get_shift_summary", {"period": "last_7_days", "total_variance": -25000.0, "shifts": shifts}))
    g.assert_not_awaited()
    assert out.splitlines()[0] == "⚠️ Selisih kas: *-Rp\u00a025.000*."
    assert "kurang 5rb" in out and "16 shift lainnya pas" in out

    # Overflow past 8 variance shifts shows +N more
    many_off = [{"staff": f"Kasir {i}", "closed_at": "2026-12-18T14:00:00+00:00", "variance": -1000.0, "notes": ""} for i in range(11)]
    out_many = build_reply_spec("get_shift_summary", {"period": "last_7_days", "total_variance": -11000.0, "shifts": many_off}, "selisih?", "id").render("")
    assert "+3 shift selisih lainnya" in out_many and "Kasir 7" in out_many and "Kasir 8" not in out_many
