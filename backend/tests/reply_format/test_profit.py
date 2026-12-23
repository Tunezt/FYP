"""Tests for get_profit formatter and P&L number safety (U5)."""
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


def test_profit_uses_indonesian_hpp_perkiraan_and_malay_labels():
    facts = {
        "period": "this_month", "period_label": "bulan ini",
        "revenue": 9734000.0, "cost_of_goods_estimate": 4268375.0,
        "cost_of_goods_lines_without_snapshot": 0,
        "recorded_expenses": 3906000.0, "net_after_expenses": 5828000.0,
    }
    spec_id = build_reply_spec("get_profit", facts, "bulan ini untung ga?", "id")
    assert spec_id is not None and composer._lead_contract_ok(spec_id.fallback_lead, spec_id.lead_contract)
    out_id = spec_id.render("")
    assert "HPP (perkiraan)" in out_id and "Est. HPP" not in out_id
    assert "HPP tidak masuk total pengeluaran" in out_id
    assert out_id.split("```")[1].splitlines()[-2] == "─" * 30
    _assert_mono_fits(out_id)

    spec_ms = build_reply_spec("get_profit", facts, "bulan ini untung?", "ms")
    assert spec_ms is not None and composer._lead_contract_ok(spec_ms.fallback_lead, spec_ms.lead_contract)
    out_ms = spec_ms.render("")
    assert "Perbelanjaan" in out_ms and "Kos (anggaran)" in out_ms
    _assert_mono_fits(out_ms)


def test_profit_rejects_hpp_as_expenses_and_double_counted_cogs():
    facts = {
        "period": "this_month", "period_label": "this month",
        "revenue": 9694000.0, "cost_of_goods_estimate": 4243875.0,
        "cost_of_goods_lines_without_snapshot": 0,
        "recorded_expenses": 3906000.0, "net_after_expenses": 5788000.0,
    }
    # Double-counted sum
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Total expenses this month were *Rp 8,149,875*.")):
        reply = asyncio.run(composer.compose_reply(_biz("en", "Sunbrew Cafe"), "how much were my total expenses this month?", "get_profit", facts))
    assert "8,149,875" not in reply
    assert "Expenses exclude estimated COGS" in reply
    assert reply.startswith("Recorded expenses this month were *Rp\u00a03,906,000*.")
    _assert_mono_fits(reply)

    # HPP value presented as expenses
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Pengeluaran bulan ini *Rp 4.243.875*.")):
        reply_hpp = asyncio.run(composer.compose_reply(_biz("id"), "pengeluaran bulan ini berapa?", "get_profit", facts))
    assert "4.243.875" not in reply_hpp.splitlines()[0]
    assert reply_hpp.startswith("Pengeluaran tercatat bulan ini *Rp\u00a03.906.000*.")


def test_loss_month_rejects_profit_word_and_double_negative():
    loss_facts = {
        "period": "this_month", "period_label": "bulan ini",
        "revenue": 100000.0, "recorded_expenses": 125000.0, "net_after_expenses": -25000.0,
    }
    # Wrong sign ("untung Rp 25.000" on a loss month) -> falls back to unsigned loss
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Bulan ini untung *Rp 25.000*.")):
        out_wrong = asyncio.run(composer.compose_reply(_biz("id"), "bulan ini untung ga?", "get_profit", loss_facts))
    assert out_wrong.splitlines()[0] == "Bulan ini rugi bersih *Rp\u00a025.000*."

    # Double negative ("rugi bersih -Rp 25.000") -> rejected, falls back to unsigned loss
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Bulan ini rugi bersih *-Rp 25.000*.")):
        out_dbl = asyncio.run(composer.compose_reply(_biz("id"), "bulan ini untung ga?", "get_profit", loss_facts))
    assert out_dbl.splitlines()[0] == "Bulan ini rugi bersih *Rp\u00a025.000*."

    # Valid signed form without loss word ("Bulan ini bersih - *Rp 25.000*.") -> normalized cleanly
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Bulan ini bersih - *Rp 25.000*.")):
        out_signed = asyncio.run(composer.compose_reply(_biz("id"), "bulan ini untung ga?", "get_profit", loss_facts))
    assert out_signed.splitlines()[0] == "Bulan ini bersih *-Rp\u00a025.000*."

    # English fallback also avoids double negative ("Net loss ...: *Rp 25,000*.")
    spec_en = build_reply_spec("get_profit", loss_facts, "am i making money?", "en")
    assert spec_en is not None and composer._lead_contract_ok(spec_en.fallback_lead, spec_en.lead_contract)
    assert "-Rp" not in spec_en.fallback_lead and "Rp 25,000" in spec_en.fallback_lead
