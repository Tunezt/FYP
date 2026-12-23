"""Unit tests for WhatsApp markup polish, reply_format helpers, and LeadContract safety (U5)."""
from __future__ import annotations

from decimal import Decimal
from types import SimpleNamespace

from app.ai import composer
from app.ai.reply_format import (
    LeadContract,
    ReplySpec,
    fmt_date,
    fmt_num,
    fmt_pct,
    fmt_qty,
    fmt_rp,
    glue_rp,
)
from app.whatsapp.markup import to_whatsapp
from app.whatsapp.processor import _reply_lang


def _biz(lang: str = "id", name: str = "Poernama"):
    return SimpleNamespace(name=name, business_type="cafe", language_preference=lang, timezone="Asia/Jakarta")


def test_markup_fixes_negative_rupiah_nbsp_quote_markers_and_fence_tags():
    assert to_whatsapp("Selisih *Rp -25.000* kemarin") == "Selisih *-Rp 25.000* kemarin"
    assert to_whatsapp("Naik (+Rp\u00a0863.000)") == "Naik (+Rp\u00a0863.000)"
    assert to_whatsapp("Naik (+Rp\u00a0863.000)", lang="en") == "Naik (+Rp\u00a0863,000)"
    assert to_whatsapp("Selisih *Rp\u00a0-25.000*") == "Selisih *-Rp\u00a025.000*"
    assert to_whatsapp("```text\nOmzet   Rp 100\n```") == "```Omzet   Rp 100```"
    assert to_whatsapp("```markdown\nA\nB\n```") == "```A\nB```"
    out = to_whatsapp("Intro 🧾\n\n> ⚠️ Peringatan penting")
    assert "⚠️" in out and "🧾" in out


def test_rupiah_rounding_negative_sub_one_and_locale_helpers():
    assert fmt_rp(-25000, "id") == "-Rp 25.000"
    assert fmt_rp(-25000, "en") == "-Rp 25,000"
    assert fmt_rp(863000, "id", signed=True) == "+Rp 863.000"
    assert fmt_rp(0, "en") == "Rp 0"
    # Sub-rupiah HALF_UP carry (999.995 -> 1.000, never 999) and no "-Rp 0".
    assert fmt_rp(Decimal("999.995"), "id") == "Rp 1.000"
    assert fmt_rp(Decimal("999.995"), "en") == "Rp 1,000"
    assert fmt_rp(Decimal("-0.001"), "id") == "Rp 0"
    # Negative quantities under 1 keep their minus sign.
    assert fmt_num(Decimal("-0.5"), "id") == "-0,5"
    assert fmt_num(Decimal("-0.5"), "en") == "-0.5"
    assert fmt_num(Decimal("-0.0"), "id") == "0"
    assert fmt_pct(76.4, "id") == "76,4%"
    assert fmt_pct(76.4, "en") == "76.4%"
    assert fmt_qty(0.018, "kg", "id", scale_small=True) == "18 g"
    assert fmt_qty(0.12, "liter", "en", scale_small=True) == "120 ml"
    assert fmt_qty(35, "cup", "en") == "35 cups"
    assert fmt_qty(1, "cup", "en") == "1 cup"
    # Malay months localize properly.
    assert fmt_date("2026-12-18", lang="id") == "18 Des"
    assert fmt_date("2026-12-18", lang="ms") == "18 Dis"
    assert fmt_date("2026-03-05", lang="ms") == "5 Mac"
    assert fmt_date("2026-08-05", lang="ms") == "5 Ogo"
    assert glue_rp("Naik (+Rp 863.000)") == "Naik (+Rp\u00a0863.000)"


def test_reply_spec_render_glues_prose_rp_but_keeps_mono_spaces():
    spec = ReplySpec(
        fallback_lead="Naik (+Rp 863.000).",
        block="```Minggu ini        Rp 3.067.000```",
        footnote="_Total: Rp 3.067.000_",
    )
    out = spec.render("")
    assert "(+Rp\u00a0863.000)" in out
    assert "_Total: Rp\u00a03.067.000_" in out
    assert "```Minggu ini        Rp 3.067.000```" in out


def test_lead_contract_rejects_wrong_sign_flipped_direction_hpp_as_expenses_and_tx_as_rp():
    # 1. Wrong sign: profit word on a loss month, or double negative ("rugi -Rp 25.000")
    loss_contract = LeadContract(
        allowed_rp=(Decimal("-25000"),),
        required_rp=Decimal("-25000"),
        polarity="loss",
        forbidden_labels=(r"\bpengeluaran\b", r"\bhpp\b", r"\bcogs\b"),
        required_labels=(r"\buntung\b", r"\brugi\b", r"\bbersih\b", r"\bloss\b", r"\bnet\b"),
    )
    assert not composer._lead_contract_ok("Bulan ini untung *Rp 25.000*.", loss_contract)
    assert not composer._lead_contract_ok("Bulan ini bersih *Rp 25.000*.", loss_contract)
    assert not composer._lead_contract_ok("Bulan ini rugi bersih *-Rp 25.000*.", loss_contract)
    assert composer._lead_contract_ok("Bulan ini rugi bersih *Rp 25.000*.", loss_contract)
    assert composer._lead_contract_ok("Bulan ini bersih *-Rp 25.000*.", loss_contract)

    # 2. Flipped direction word: "naik 20%" or "up 20%" when sales fell
    down_contract = LeadContract(
        allowed_rp=(Decimal("-500000"),),
        allowed_pct=(Decimal("-20"),),
        required_pct=Decimal("-20"),
        polarity="down",
    )
    assert not composer._lead_contract_ok("Penjualan minggu ini *naik 20%* (+Rp 500.000).", down_contract)
    assert not composer._lead_contract_ok("Penjualan minggu ini *naik 20%*.", down_contract)
    assert not composer._lead_contract_ok("Sales this week are *up 20%*.", down_contract)
    assert not composer._lead_contract_ok("Penjualan minggu ini *turun 20%* (+Rp 500.000).", down_contract)
    assert composer._lead_contract_ok("Penjualan minggu ini *turun 20%* (-Rp 500.000).", down_contract)
    assert composer._lead_contract_ok("Sales this week are *down 20%* (-Rp 500,000).", down_contract)

    # 3. HPP shown as expenses (wrong value AND wrong label when values coincide)
    exp_contract = LeadContract(
        allowed_rp=(Decimal("30000"),),
        required_rp=Decimal("30000"),
        polarity="nonneg",
        forbidden_labels=(r"\bhpp\b", r"\bcogs\b", r"\bcost of goods\b", r"\buntung\b", r"\bprofit\b"),
        required_labels=(r"\bpengeluaran\b", r"\bbiaya\b", r"\bexpense\w*\b", r"\bspend\w*\b", r"\bspent\b"),
    )
    assert not composer._lead_contract_ok("Pengeluaran bulan ini *Rp 40.000*.", exp_contract)
    assert not composer._lead_contract_ok("HPP bulan ini *Rp 30.000*.", exp_contract)
    assert composer._lead_contract_ok("Pengeluaran bulan ini *Rp 30.000*.", exp_contract)

    # 4. Transaction count rendered as Rupiah ("Rp 12" when revenue is 40.000 and tx is 12)
    sales_contract = LeadContract(
        allowed_rp=(Decimal("40000"),),
        required_rp=Decimal("40000"),
        allowed_plain=(Decimal("12"),),
        polarity="nonneg",
    )
    assert not composer._lead_contract_ok("Penjualan hari ini *Rp 12*.", sales_contract)
    assert composer._lead_contract_ok("Penjualan hari ini *Rp 40.000*.", sales_contract)


def test_mixed_language_keeps_indonesian_business_default():
    # Pure English on ID business -> English
    assert _reply_lang(_biz("id"), "how much did I sell yesterday?") == "en"
    # Pure Indonesian on EN business -> Indonesian
    assert _reply_lang(_biz("en"), "bulan ini untung ga?") == "id"
    # Mixed ID/EN questions on Poernama MUST keep Indonesian, never flip to English tables!
    assert _reply_lang(_biz("id"), "stock left berapa") == "id"
    assert _reply_lang(_biz("id"), "best selling item minggu ini") == "id"
    assert composer.resolve_reply_language("stock left berapa", "id") == "id"
    assert composer.resolve_reply_language("best selling item minggu ini", "id") == "id"
    # Malay business stays Malay and gets Malay composer rule.
    assert composer.resolve_reply_language("jualan semalam berapa?", "ms") == "ms"
    assert "Bahasa Malaysia" in composer._language_rule("jualan semalam berapa?", "ms")
    assert _reply_lang(_biz("id"), "halo") == "id"
    assert _reply_lang(_biz("en"), "hey") == "en"
