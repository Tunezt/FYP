"""Tests for search_history (found) formatter (U5)."""
from __future__ import annotations

import re

from app.ai.reply_format import MONO_MAX, build_reply_spec

_FENCE_RE = re.compile(r"```([\s\S]*?)```")


def _assert_mono_fits(text: str) -> None:
    for m in _FENCE_RE.finditer(text):
        for ln in m.group(1).splitlines():
            assert len(ln) <= MONO_MAX + 2, f"Mono line too wide ({len(ln)} chars): {ln!r}"


def test_receipt_lookup_leads_with_item_total_and_hides_unrelated_lines():
    facts_id = {
        "matches": [
            {
                "content": "Nota pembelian dari Toko Supply tanggal 2026-11-20.\n5 kg Gula Aren Rp 190000\n12 liter Susu UHT Rp 204000\n2 kg Biji Arabica Rp 290000\nTotal Rp 684000",
                "supplier": "Toko Supply",
                "date": "2026-11-20T00:00:00+00:00",
                "total_amount": 684000.0,
            },
            {
                "content": "Nota pembelian dari Toko Supply tanggal 2026-11-08.\n2 kg Gula Aren Rp 76000\n3 kg Biji Arabica Rp 420000\nTotal Rp 496000",
                "supplier": "Toko Supply",
                "date": "2026-11-08T00:00:00+00:00",
                "total_amount": 496000.0,
            },
        ]
    }
    out_id = build_reply_spec("search_history", facts_id, "pernah beli gula aren dari toko supply?", "id").render("")
    assert "*7 kg Gula Aren*" in out_id and "Rp\u00a0266.000" in out_id
    assert "20 Nov 2026" in out_id and "Rp 190.000" in out_id
    assert " 8 Nov 2026 · 2 kg" in out_id and "Rp 76.000" in out_id
    assert "Susu UHT" not in out_id and "Biji Arabica" not in out_id
    _assert_mono_fits(out_id)

    facts_en = {
        "matches": [
            {
                "content": "Nota pembelian dari Roast Supply Co tanggal 2026-11-20.\n5 kg Palm Sugar Rp 190000\n12 liter Fresh UHT Milk Rp 204000\nTotal Rp 684000",
                "supplier": "Roast Supply Co",
                "date": "2026-11-20T00:00:00+00:00",
                "total_amount": 684000.0,
            },
            {
                "content": "Nota pembelian dari Roast Supply Co tanggal 2026-11-08.\n2 kg Palm Sugar Rp 76000\n3 kg Arabica Beans Rp 420000\nTotal Rp 496000",
                "supplier": "Roast Supply Co",
                "date": "2026-11-08T00:00:00+00:00",
                "total_amount": 496000.0,
            },
        ]
    }
    out_en = build_reply_spec("search_history", facts_en, "have I bought palm sugar from Roast Supply Co?", "en").render("")
    assert "*7 kg Palm Sugar*" in out_en and "Rp\u00a0266,000" in out_en
    assert "Fresh UHT Milk" not in out_en and "Arabica Beans" not in out_en
    _assert_mono_fits(out_en)


def test_receipt_lookup_shows_overflow_note_past_15_matches():
    many = {
        "matches": [
            {
                "content": f"Nota pembelian dari Toko Supply tanggal 2026-11-{i + 1:02d}.\n1 kg Gula Aren Rp 38000\nTotal Rp 38000",
                "supplier": "Toko Supply",
                "date": f"2026-11-{i + 1:02d}T00:00:00+00:00",
                "total_amount": 38000.0,
            }
            for i in range(18)
        ]
    }
    out = build_reply_spec("search_history", many, "pernah beli gula aren?", "id").render("")
    assert "*18 kg Gula Aren*" in out and "+3 nota lainnya." in out
    _assert_mono_fits(out)
