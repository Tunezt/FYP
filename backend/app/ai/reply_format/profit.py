"""Formatter for `get_profit` (profit-month, profit-expenses)."""
from __future__ import annotations

import re
from decimal import ROUND_HALF_UP, Decimal

from app.ai.reply_format.core import (
    LeadContract,
    ReplySpec,
    _cap_first,
    _dec,
    _kv_table,
    _period_label,
    _t,
    collect_allowed_numbers,
    fmt_rp,
    register,
)

_EXPENSE_RE = re.compile(
    r"\b(pengeluaran|biaya|expense\w*|spend\w*|spent|perbelanjaan|beban|keluar uang)\b",
    re.I,
)
_REVENUE_RE = re.compile(r"\b(omzet|omset|pendapatan|pemasukan|revenue|sales)\b", re.I)

_EXPENSE_REQUIRED_LABELS = (
    r"\bpengeluaran\b",
    r"\bbiaya\b",
    r"\bbeban\b",
    r"\bperbelanjaan\b",
    r"\bexpense\w*\b",
    r"\bspend\w*\b",
    r"\bspent\b",
)
_EXPENSE_FORBIDDEN_LABELS = (
    r"\bhpp\b",
    r"\bcogs\b",
    r"\bcost of goods\b",
    r"\buntung\b",
    r"\blaba\b",
    r"\brugi\b",
    r"\bprofit\b",
    r"\bloss\b",
    r"\bnet\b",
    r"\bbersih\b",
    r"\bomzet\b",
    r"\bomset\b",
    r"\brevenue\b",
    r"\bpendapatan\b",
)
_NET_REQUIRED_LABELS = (
    r"\buntung\b",
    r"\blaba\b",
    r"\bbersih\b",
    r"\brugi\b",
    r"\bkerugian\b",
    r"\bdefisit\b",
    r"\bprofit\w*\b",
    r"\bnet\b",
    r"\bloss\w*\b",
    r"\bmaking money\b",
    r"\bimpas\b",
    r"\bbreak[- ]?even\b",
)
_NET_FORBIDDEN_LABELS = (
    r"(?<!setelah )(?<!dikurangi )\bpengeluaran\b",
    r"(?<!selepas )(?<!tolak )\bperbelanjaan\b",
    r"(?<!after )\bexpense\w*\b",
    r"\bhpp\b",
    r"\bcogs\b",
    r"\bcost of goods\b",
    r"\bomzet\b",
    r"\bomset\b",
    r"\brevenue\b",
    r"\bpendapatan\b",
)


@register("get_profit")
def format_profit(facts: dict, user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if "revenue" not in facts and "recorded_expenses" not in facts:
        return None
    rev = _dec(facts.get("revenue")) or Decimal(0)
    exp = _dec(facts.get("recorded_expenses")) or Decimal(0)
    net = _dec(facts.get("net_after_expenses"))
    if net is None:
        net = Decimal(0)
    cogs = _dec(facts.get("cost_of_goods_estimate"))
    no_snap = int(facts.get("cost_of_goods_lines_without_snapshot") or 0)
    label = _period_label(facts.get("period"), facts.get("period_label"), lang)

    asks_exp = bool(_EXPENSE_RE.search(user_message or "") and not _REVENUE_RE.search(user_message or ""))
    if asks_exp:
        lead = _t(
            lang,
            f"Pengeluaran tercatat {label} *{fmt_rp(exp, lang)}*.",
            f"Recorded expenses {label} were *{fmt_rp(exp, lang)}*.",
            f"Perbelanjaan direkod {label}: *{fmt_rp(exp, lang)}*.",
        )
        hint = (
            "Answer with recorded_expenses ONLY in *bold*. "
            "NEVER add recorded_expenses and cost_of_goods_estimate together."
        )
        contract = LeadContract(
            allowed_rp=(exp,),
            required_rp=exp,
            allowed_plain=(Decimal(7), Decimal(30)),
            polarity="nonneg",
            forbidden_labels=_EXPENSE_FORBIDDEN_LABELS,
            required_labels=_EXPENSE_REQUIRED_LABELS,
        )
    elif net < 0:
        lead = _t(
            lang,
            f"{_cap_first(label)} rugi bersih *{fmt_rp(abs(net), lang)}*.",
            f"Net loss after expenses {label}: *{fmt_rp(abs(net), lang)}*.",
            f"{_cap_first(label)} rugi bersih *{fmt_rp(abs(net), lang)}*.",
        )
        hint = (
            "Answer with net_after_expenses as a loss in *bold*. "
            "Use unsigned Rp after 'rugi'/'loss' (never double-negative like 'rugi -Rp')."
        )
        contract = LeadContract(
            allowed_rp=(net,),
            required_rp=net,
            allowed_plain=(Decimal(7), Decimal(30)),
            polarity="loss",
            forbidden_labels=_NET_FORBIDDEN_LABELS,
            required_labels=_NET_REQUIRED_LABELS,
        )
    else:
        lead = _t(
            lang,
            f"{_cap_first(label)} bersih *{fmt_rp(net, lang)}*.",
            f"Net after expenses {label}: *{fmt_rp(net, lang)}*.",
            f"{_cap_first(label)} bersih *{fmt_rp(net, lang)}*.",
        )
        hint = "Answer with net_after_expenses in *bold*. NEVER add expenses and COGS together."
        contract = LeadContract(
            allowed_rp=(net,),
            required_rp=net,
            allowed_plain=(Decimal(7), Decimal(30)),
            polarity="profit",
            forbidden_labels=_NET_FORBIDDEN_LABELS,
            required_labels=_NET_REQUIRED_LABELS,
        )

    exp_str = fmt_rp(-exp, lang) if exp > 0 else fmt_rp(0, lang)
    rows: list[tuple[str, str] | None] = [
        (_t(lang, "Omzet", "Revenue", "Jualan"), fmt_rp(rev, lang)),
        (_t(lang, "Pengeluaran", "Expenses", "Perbelanjaan"), exp_str),
        None,
        (_t(lang, "Bersih", "Net", "Bersih"), fmt_rp(net, lang)),
    ]
    if cogs is not None:
        rows.append(None)
        rows.append((_t(lang, "HPP (perkiraan)", "Est. COGS", "Kos (anggaran)"), fmt_rp(cogs.quantize(Decimal(1), ROUND_HALF_UP), lang)))

    foot = _t(
        lang,
        "_Bersih = omzet dikurangi pengeluaran tercatat. HPP tidak masuk total pengeluaran agar belanja bahan tidak dihitung dua kali._",
        "_Net = revenue minus recorded expenses. Expenses exclude estimated COGS to avoid counting ingredients twice._",
        "_Bersih = jualan tolak perbelanjaan direkod. Anggaran kos bahan tidak termasuk dalam jumlah perbelanjaan supaya belian bahan tidak dikira dua kali._",
    )
    if no_snap > 0:
        extra = _t(
            lang,
            f" ({no_snap} baris lama memakai harga pokok saat ini.)",
            f" ({no_snap} older line(s) use today's cost.)",
            f" ({no_snap} baris lama menggunakan kos semasa.)",
        )
        foot = foot[:-1] + extra + "_"

    allowed = collect_allowed_numbers(facts)
    return ReplySpec(
        fallback_lead=lead,
        # An expense question has exactly one answer. No model paraphrase
        # can fold the separate estimate back into that number.
        lock_lead=asks_exp,
        block=_kv_table(rows),
        footnote=foot,
        allowed_numbers=allowed,
        lead_contract=contract,
        hint=hint,
    )
