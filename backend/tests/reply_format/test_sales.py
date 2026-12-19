"""Tests for get_sales_summary formatter (U5)."""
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


def test_zero_sales_is_locked_and_cannot_hallucinate_rp_0_500():
    facts = {"period": "today", "period_label": "today", "revenue": 0.0, "transactions": 0, "units_sold": 0.0, "top_items": []}
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Total sales for today are *Rp 0,500*.")) as g:
        reply = asyncio.run(composer.compose_reply(_biz("en", "Sunbrew Cafe"), "how much did I sell today?", "get_sales_summary", facts))
    g.assert_not_awaited()
    assert "*Rp\u00a00*" in reply and "0,500" not in reply


def test_sales_today_strips_sebesar_and_aligns_single_top_item():
    facts = {
        "period": "today", "period_label": "hari ini",
        "revenue": 40000.0, "transactions": 2, "units_sold": 2.0,
        "top_items": [{"name": "Kopi Arabica (cup)", "quantity": 2.0, "revenue": 40000.0}],
    }
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Pendapatan hari ini sebesar *Rp 40.000*.")):
        reply = asyncio.run(composer.compose_reply(_biz("id"), "berapa penjualan hari ini?", "get_sales_summary", facts))
    assert "sebesar" not in reply.lower()
    assert "1. Kopi Arabica (cup)" in reply and "Rp 40.000" in reply
    _assert_mono_fits(reply)


def test_sales_lead_rejects_tx_count_as_rp_and_invented_pcs():
    facts = {
        "period": "this_week", "period_label": "minggu ini (Sen-Min)",
        "revenue": 3067000.0, "transactions": 127, "units_sold": 136.0,
        "top_items": [
            {"name": "Es Kopi Susu", "quantity": 33.0, "revenue": 776000.0},
            {"name": "Kopi Arabica (cup)", "quantity": 23.0, "revenue": 460000.0},
        ],
    }
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Penjualan minggu ini *Rp 127*.")):
        reply_bad = asyncio.run(composer.compose_reply(_biz("id"), "penjualan minggu ini?", "get_sales_summary", facts))
    assert "Rp\u00a0127" not in reply_bad and "Rp\u00a03.067.000" in reply_bad

    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Paling laku minggu ini: *Es Kopi Susu*, *33 pcs*.")):
        reply = asyncio.run(composer.compose_reply(_biz("id"), "apa menu paling laku minggu ini?", "get_sales_summary", facts))
    assert "pcs" not in reply.lower()
    assert "Rp 776.000" in reply and "Kopi Arabica (cup)" in reply
    _assert_mono_fits(reply)


def test_cross_language_and_malay_sales_formatting():
    facts = {"period": "yesterday", "period_label": "kemarin", "revenue": 1338000.0, "transactions": 53, "units_sold": 59.0, "top_items": []}
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Sales yesterday were *Rp 1,338,000*.")):
        reply = asyncio.run(composer.compose_reply(_biz("id"), "how much did I sell yesterday?", "get_sales_summary", facts))
    assert "kemarin" not in reply.lower() and "53 orders" in reply and "Rp\u00a01,338,000" in reply

    spec_ms = build_reply_spec("get_sales_summary", facts, "jualan semalam berapa?", "ms")
    assert spec_ms is not None and composer._lead_contract_ok(spec_ms.fallback_lead, spec_ms.lead_contract)
    assert "Jualan semalam" in spec_ms.fallback_lead and "kemarin" not in spec_ms.fallback_lead.lower()
