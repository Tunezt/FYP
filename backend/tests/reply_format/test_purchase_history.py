"""Tests for get_purchase_history formatter (U5)."""
from __future__ import annotations

import re

from app.ai import composer
from app.ai.reply_format import MONO_MAX, build_reply_spec

_FENCE_RE = re.compile(r"```([\s\S]*?)```")


def _assert_mono_fits(text: str) -> None:
    for m in _FENCE_RE.finditer(text):
        for ln in m.group(1).splitlines():
            assert len(ln) <= MONO_MAX + 2, f"Mono line too wide ({len(ln)} chars): {ln!r}"


def test_purchase_history_shows_all_13_with_dates_and_collapses_above_15():
    ph_13 = {
        "found": True, "period": "last_30_days", "period_label": "30 hari terakhir",
        "supplier": None, "total_received": 5130000.0,
        "receipts": [
            {"number": i, "received_at": f"2026-12-{18 - i:02d}T02:00:00+00:00", "supplier": f"Toko {i}", "total": 100000.0, "lines": 1}
            for i in range(13)
        ],
    }
    spec = build_reply_spec("get_purchase_history", ph_13, "riwayat belanja 30 hari?", "id")
    assert spec is not None and composer._lead_contract_ok(spec.fallback_lead, spec.lead_contract)
    out = spec.render("")
    assert "Toko 0" in out and "Toko 12" in out and "terbaru" not in out
    assert "18 Des · Toko 0" in out and "Dec" not in out
    _assert_mono_fits(out)

    ph_18 = {
        **ph_13,
        "receipts": [
            {"number": i, "received_at": "2026-12-18T02:00:00+00:00", "supplier": f"Sup {i}", "total": 100000.0, "lines": 1}
            for i in range(18)
        ],
    }
    out_18 = build_reply_spec("get_purchase_history", ph_18, "show purchase history", "en").render("")
    assert "Sup 14" in out_18 and "Sup 15" not in out_18 and "+3 more receipts" in out_18
    assert out_18.count("#") == 15 and "18 Dec · Sup 12\n  #12 · 1 item" in out_18
    filtered = build_reply_spec("get_purchase_history", {**ph_18, "supplier": "Shop"}, "", "en").render("")
    assert "#12 · 1 item" in filtered
    _assert_mono_fits(out_18)
