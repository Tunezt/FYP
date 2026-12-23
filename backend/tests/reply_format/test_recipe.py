"""Tests for get_recipe_cost formatter (U5)."""
from __future__ import annotations

import re

from app.ai import composer
from app.ai.reply_format import MONO_MAX, build_reply_spec

_FENCE_RE = re.compile(r"```([\s\S]*?)```")


def _assert_mono_fits(text: str) -> None:
    for m in _FENCE_RE.finditer(text):
        for ln in m.group(1).splitlines():
            assert len(ln) <= MONO_MAX + 2, f"Mono line too wide ({len(ln)} chars): {ln!r}"


def test_recipe_cost_scales_units_localizes_and_checks_contract():
    facts = {
        "found": True, "item": "Es Kopi Susu", "cost_per_unit": 5185.0,
        "note": "harga jual 22000, margin kotor 76.4%",
        "components": [
            {"component": "Biji Arabica", "quantity": 0.018, "unit": "kg", "unit_cost": 145666.67, "cost": 2622.0},
            {"component": "Susu UHT", "quantity": 0.12, "unit": "liter", "unit_cost": 16625.0, "cost": 1995.0},
            {"component": "Gula Aren", "quantity": 0.015, "unit": "kg", "unit_cost": 37866.67, "cost": 568.0},
        ],
    }
    spec_id = build_reply_spec("get_recipe_cost", facts, "modal es kopi susu?", "id")
    assert spec_id is not None and composer._lead_contract_ok(spec_id.fallback_lead, spec_id.lead_contract)
    # Must reject quoting component cost instead of total recipe cost in headline.
    assert not composer._lead_contract_ok("Modal Es Kopi Susu *Rp 2.622*.", spec_id.lead_contract)
    out_id = spec_id.render("")
    assert "18 g" in out_id and "120 ml" in out_id and "76,4%" in out_id and "0.018" not in out_id
    _assert_mono_fits(out_id)

    spec_en = build_reply_spec("get_recipe_cost", facts, "cost of latte?", "en")
    assert spec_en is not None and composer._lead_contract_ok(spec_en.fallback_lead, spec_en.lead_contract)
    out_en = spec_en.render("")
    assert "Sell price" in out_en and "Gross margin" in out_en and "76.4%" in out_en
    assert "harga jual" not in out_en and "margin kotor" not in out_en
    _assert_mono_fits(out_en)

    spec_ms = build_reply_spec("get_recipe_cost", facts, "kos kopi susu?", "ms")
    assert spec_ms is not None and "Margin kasar" in spec_ms.render("")

    facts["components"][1]["component"] = "Fresh UHT Milk"
    rows = build_reply_spec("get_recipe_cost", facts, "cost?", "en").render("").split("```")[1].splitlines()
    assert rows[0].index("18 g") + 2 == rows[1].index("120 ml") + 3 == rows[2].index("15 g") + 2
    assert len(rows[0]) == len(rows[1]) == len(rows[2]) <= MONO_MAX
