"""Tests for compare_periods formatter (U5)."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai import composer
from app.ai.reply_format import build_reply_spec


def _biz(lang: str = "id", name: str = "Poernama"):
    return SimpleNamespace(name=name, business_type="cafe", language_preference=lang, timezone="Asia/Jakarta")


def test_compare_marks_swapped_trimmed_side_and_keeps_rp_glued():
    swapped = {
        "period_a": {"period": "last_week", "period_label": "periode sama minggu lalu", "revenue": 2204000.0, "transactions": 84, "units_sold": 97.0},
        "period_b": {"period": "this_week", "period_label": "minggu ini", "revenue": 3067000.0, "transactions": 127, "units_sold": 136.0},
        "revenue_delta": -863000.0,
        "revenue_delta_pct": -28.1,
        "note": "the earlier period is cut to the same stretch as the running one, so the two are comparable",
    }
    spec = build_reply_spec("compare_periods", swapped, "minggu lalu vs minggu ini", "id")
    assert spec is not None and composer._lead_contract_ok(spec.fallback_lead, spec.lead_contract)
    out = spec.render("")
    assert "Minggu lalu*" in out and "Minggu ini*" not in out
    assert "(-Rp\u00a0863.000)" in out


def test_compare_rejects_flipped_up_word_when_sales_fell():
    down_facts = {
        "period_a": {"period": "this_week", "period_label": "minggu ini", "revenue": 1600000.0, "transactions": 60, "units_sold": 70.0},
        "period_b": {"period": "last_week", "period_label": "periode sama minggu lalu", "revenue": 2000000.0, "transactions": 80, "units_sold": 90.0},
        "revenue_delta": -400000.0,
        "revenue_delta_pct": -20.0,
        "note": "cut",
    }
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Penjualan minggu ini *naik 20%* (+Rp 400.000).")):
        out = asyncio.run(composer.compose_reply(_biz("id"), "penjualan minggu ini vs minggu lalu", "compare_periods", down_facts))
    assert "turun 20%" in out and "naik" not in out.lower()
    assert "(-Rp\u00a0400.000)" in out


def test_compare_normal_order_marks_period_b_and_malay_labels():
    normal = {
        "period_a": {"period": "this_week", "period_label": "minggu ini", "revenue": 3067000.0, "transactions": 127, "units_sold": 136.0},
        "period_b": {"period": "last_week", "period_label": "periode sama minggu lalu", "revenue": 2204000.0, "transactions": 84, "units_sold": 97.0},
        "revenue_delta": 863000.0,
        "revenue_delta_pct": 39.2,
        "note": "cut",
    }
    spec_ms = build_reply_spec("compare_periods", normal, "jualan minggu ini vs minggu lalu", "ms")
    assert spec_ms is not None and composer._lead_contract_ok(spec_ms.fallback_lead, spec_ms.lead_contract)
    out_ms = spec_ms.render("")
    assert "Minggu lalu*" in out_ms and "Minggu ini*" not in out_ms
    assert "Beza" in out_ms and "Tempoh lepas" in out_ms
