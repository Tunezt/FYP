"""Formatter for `compare_periods` (sales-compare)."""
from __future__ import annotations

from decimal import Decimal

from app.ai.reply_format.core import (
    LeadContract,
    ReplySpec,
    _dec,
    _kv_table,
    _period_label,
    _period_short,
    _t,
    collect_allowed_numbers,
    fmt_int,
    fmt_num,
    fmt_pct,
    fmt_rp,
    register,
)

_FAIR_PAIRS = {("today", "yesterday"), ("this_week", "last_week"), ("this_month", "last_month")}


def _trimmed_sides(pa: dict, pb: dict, has_note: bool) -> tuple[bool, bool]:
    if not has_note:
        return False, False
    pa_key, pb_key = pa.get("period"), pb.get("period")
    if (pb_key, pa_key) in _FAIR_PAIRS:
        return True, False
    if (pa_key, pb_key) in _FAIR_PAIRS:
        return False, True
    la_raw = str(pa.get("period_label") or "").lower()
    if "periode sama" in la_raw or "same period" in la_raw:
        return True, False
    return False, True


@register("compare_periods")
def format_compare_periods(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    pa = facts.get("period_a")
    pb = facts.get("period_b")
    if not isinstance(pa, dict) or not isinstance(pb, dict):
        return None
    rev_a = _dec(pa.get("revenue")) or Decimal(0)
    rev_b = _dec(pb.get("revenue")) or Decimal(0)
    delta = _dec(facts.get("revenue_delta"))
    if delta is None:
        delta = Decimal(0)
    # "Down 160%" says nothing about a day below zero: that one is told in rupiah.
    pct = _dec(facts.get("revenue_delta_pct")) if rev_a >= 0 else None
    trimmed_a, trimmed_b = _trimmed_sides(pa, pb, bool(facts.get("note")))
    la = _period_label(pa.get("period"), pa.get("period_label"), lang)
    lb = _period_label(pb.get("period"), pb.get("period_label"), lang)
    sa = _period_short(pa.get("period"), pa.get("period_label"), lang) + ("*" if trimmed_a else "")
    sb = _period_short(pb.get("period"), pb.get("period_label"), lang) + ("*" if trimmed_b else "")

    if pct is not None and delta != 0:
        if lang == "en":
            direction = "up" if delta > 0 else "down"
            lead = f"Sales {la} are *{direction} {fmt_pct(abs(pct), lang)}* ({fmt_rp(delta, lang, signed=True)})."
        elif lang == "ms":
            direction = "naik" if delta > 0 else "turun"
            lead = f"Jualan {la} *{direction} {fmt_pct(abs(pct), lang)}* ({fmt_rp(delta, lang, signed=True)})."
        else:
            direction = "naik" if delta > 0 else "turun"
            lead = f"Penjualan {la} *{direction} {fmt_pct(abs(pct), lang)}* ({fmt_rp(delta, lang, signed=True)})."
        contract = LeadContract(
            allowed_rp=(delta, rev_a, rev_b),
            allowed_pct=(pct if (delta > 0 and pct > 0) or (delta < 0 and pct < 0) else (-abs(pct) if delta < 0 else abs(pct)),),
            required_pct=-abs(pct) if delta < 0 else abs(pct),
            allowed_plain=(Decimal(7), Decimal(30)),
            polarity="up" if delta > 0 else "down",
        )
    elif delta == 0:
        lead = _t(
            lang,
            f"Penjualan {la} sama dengan {lb} (*{fmt_rp(rev_a, lang)}*).",
            f"Sales {la} match {lb} (*{fmt_rp(rev_a, lang)}*).",
            f"Jualan {la} sama dengan {lb} (*{fmt_rp(rev_a, lang)}*).",
        )
        contract = LeadContract(
            allowed_rp=(rev_a,),
            required_rp=rev_a,
            allowed_pct=(Decimal(0),),
            allowed_plain=(Decimal(7), Decimal(30)),
            polarity="flat",
        )
    else:
        lead = _t(
            lang,
            f"Penjualan {la} *{fmt_rp(rev_a, lang)}*.",
            f"Sales {la} reached *{fmt_rp(rev_a, lang)}*.",
            f"Jualan {la}: *{fmt_rp(rev_a, lang)}*.",
        )
        contract = LeadContract(
            allowed_rp=(rev_a, delta),
            required_rp=rev_a,
            allowed_plain=(Decimal(7), Decimal(30)),
            polarity="up" if delta > 0 else "down",
        )

    tx_a, tx_b = int(pa.get("transactions") or 0), int(pb.get("transactions") or 0)
    u_a, u_b = (
        fmt_num(u, lang) if u >= 0 else f"{fmt_num(-u, lang)} {_t(lang, 'kembali', 'returned', 'dipulangkan')}"
        for u in (_dec(p.get("units_sold")) or Decimal(0) for p in (pa, pb))
    )
    rows: list[tuple[str, str] | None] = [
        (sa, fmt_rp(rev_a, lang)),
        (sb, fmt_rp(rev_b, lang)),
        None,
        (_t(lang, "Selisih", "Change", "Beza"), fmt_rp(delta, lang, signed=True)),
        (_t(lang, "Transaksi", "Orders", "Transaksi"), f"{fmt_int(tx_a, lang)} vs {fmt_int(tx_b, lang)}"),
        (_t(lang, "Item terjual", "Items", "Item terjual"), f"{u_a} vs {u_b}"),
    ]
    foot = ""
    if trimmed_a or trimmed_b:
        foot = _t(
            lang,
            "_*Periode lalu dipotong ke rentang waktu yang sama agar perbandingannya adil._",
            "_*Earlier period trimmed to the same point in time for a fair comparison._",
            "_*Tempoh lepas dipotong ke rentang masa yang sama agar perbandingan adil._",
        )
    allowed = collect_allowed_numbers(facts, (abs(delta),))
    hint = "Lead with whether period_a is up or down vs period_b (use exact delta_pct and signed delta). Never say 'pcs'."
    return ReplySpec(
        fallback_lead=lead,
        block=_kv_table(rows),
        footnote=foot,
        forbid_pcs=True,
        allowed_numbers=allowed,
        lead_contract=contract,
        hint=hint,
    )
