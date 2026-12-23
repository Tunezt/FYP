"""Tests for get_supplier_prices formatter (U5)."""
from __future__ import annotations

from app.ai import composer
from app.ai.reply_format import build_reply_spec


def test_supplier_prices_grouped_cheapest_first_with_deltas_and_overflow():
    sp = {
        "found": True,
        "prices": [
            {"item": "Gula Aren", "unit": "kg", "supplier": "Grosir Barokah", "last_price": 40000, "last_bought_at": "2026-12-10T04:00:00+00:00", "previous_price": 36000, "change_pct": 11.1},
            {"item": "Gula Aren", "unit": "kg", "supplier": "Toko Supply", "last_price": 36000, "last_bought_at": "2026-11-24T03:00:00+00:00", "previous_price": 38000, "change_pct": -5.3},
            {"item": "Biji Arabica", "unit": "kg", "supplier": "Toko Supply", "last_price": 165000, "last_bought_at": "2026-12-18T02:00:00+00:00", "previous_price": 145000, "change_pct": 13.8},
        ],
    }
    out = build_reply_spec("get_supplier_prices", sp, "harga supplier?", "id").render("")
    assert out.index("Toko Supply (↓ 5,3%)") < out.index("Grosir Barokah (↑ 11,1%)")
    assert "↑ 13,8%" in out and "18 Des" in out
    assert "36.000/kg · 24 Nov\n  _Toko Supply" in out
    assert "40.000/kg · 10 Des\n  _Grosir Barokah" in out

    one = {"found": True, "prices": [sp["prices"][2]]}
    spec_one = build_reply_spec("get_supplier_prices", one, "harga biji arabica?", "id")
    assert spec_one is not None and composer._lead_contract_ok(spec_one.fallback_lead, spec_one.lead_contract)
