"""Tests for get_customer_summary formatter (U5)."""
from __future__ import annotations

import re

from app.ai import composer
from app.ai.reply_format import MONO_MAX, build_reply_spec

_FENCE_RE = re.compile(r"```([\s\S]*?)```")


def _assert_mono_fits(text: str) -> None:
    for m in _FENCE_RE.finditer(text):
        for ln in m.group(1).splitlines():
            assert len(ln) <= MONO_MAX + 2, f"Mono line too wide ({len(ln)} chars): {ln!r}"


def test_customer_summary_formats_top_5_and_overflow_note():
    custs = [
        {"name": f"Customer {i}", "period_visits": 35 - i, "points_balance": 1000, "period_spend": 893000.0 - i * 10000}
        for i in range(7)
    ]
    spec = build_reply_spec("get_customer_summary", {"found": True, "period": "this_month", "customers": custs}, "pelanggan?", "id")
    assert spec is not None and composer._lead_contract_ok(spec.fallback_lead, spec.lead_contract)
    out = spec.render("")
    assert "Customer 4" in out and "Customer 5" not in out and "+2 pelanggan lainnya" in out
    _assert_mono_fits(out)
