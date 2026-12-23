"""Tests for get_promo_performance formatter (U5)."""
from __future__ import annotations

from app.ai import composer
from app.ai.reply_format import build_reply_spec


def test_promo_performance_shows_total_cost_and_overflow_past_8():
    promos = [
        {"name": f"Promo {i}", "is_active": True, "applications": i, "given_away": 10000.0, "order_revenue": 50000.0}
        for i in range(10)
    ]
    spec = build_reply_spec("get_promo_performance", {"period": "this_month", "total_cost": 100000.0, "promos": promos}, "promo?", "id")
    assert spec is not None and composer._lead_contract_ok(spec.fallback_lead, spec.lead_contract)
    out = spec.render("")
    assert "Promo 7" in out and "Promo 8" not in out and "+2 promo lainnya — lihat semua di halaman Promo." in out
    assert "Jalan, belum dipakai" in out  # Promo 0 has applications == 0, is_active == True
    en = build_reply_spec("get_promo_performance", {"promos": promos[:3]}, "promos?", "en")
    assert en.subline == "3 promos active"
