"""Formatter for `get_recipe_cost` (recipe-cost)."""
from __future__ import annotations

import re
from decimal import Decimal
from typing import Any

from app.ai.reply_format.core import (
    MONO_MAX,
    MONO_WIDTH,
    LeadContract,
    ReplySpec,
    _dec,
    _kv_line,
    _mono,
    _not_found_spec,
    _t,
    collect_allowed_numbers,
    fmt_pct,
    fmt_qty,
    fmt_rp,
    register,
)

_RECIPE_NOTE_RE = re.compile(
    r"harga jual\s+(\d+(?:\.\d+)?)\s*,\s*margin kotor\s+(-?\d+(?:\.\d+)?)%",
    re.I,
)


@register("get_recipe_cost")
def format_recipe_cost(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if facts.get("found") is False:
        return _not_found_spec(str(facts.get("query") or ""), list(facts.get("known_items") or []), "item", lang)
    if "cost_per_unit" not in facts:
        return None
    item = str(facts.get("item") or "").strip()
    cost = _dec(facts.get("cost_per_unit"))
    if cost is None:
        return None
    note = str(facts.get("note") or "")
    comps = list(facts.get("components") or [])
    others = ", ".join(str(n) for n in facts.get("also_named") or [])
    also = "\n" + _t(lang, f"_Ada juga: {others}._", f"_Also: {others}._", f"_Ada juga: {others}._") if others else ""

    if not comps:
        lead = _t(
            lang,
            f"Modal *{item}* tercatat *{fmt_rp(cost, lang)}*.",
            f"Recorded cost for *{item}* is *{fmt_rp(cost, lang)}*.",
            f"Kos direkod untuk *{item}*: *{fmt_rp(cost, lang)}*.",
        )
        foot = _t(
            lang,
            "_Belum ada resep — memakai harga pokok tercatat._",
            "_No recipe set — showing recorded item cost._",
            "_Tiada resipi ditetapkan — menggunakan kos direkod._",
        )
        return ReplySpec(fallback_lead=lead, footnote=foot + also, lock_lead=True)

    sell_d: Decimal | None = None
    margin_d: Decimal | None = None
    if m := _RECIPE_NOTE_RE.search(note):
        sell_d = _dec(m.group(1))
        margin_d = _dec(m.group(2))

    formatted = []
    extras: list[Any] = []
    if sell_d is not None:
        extras.append(sell_d)
    if margin_d is not None:
        extras.append(margin_d)
    for c in comps:
        cname = str(c.get("component") or "").strip()
        q_raw = _dec(c.get("quantity")) or Decimal(0)
        unit = str(c.get("unit") or "").strip()
        q_str = fmt_qty(q_raw, unit, lang, scale_small=True)
        if Decimal(0) < abs(q_raw) < Decimal(1) and unit.lower() in ("kg", "l", "liter", "litre"):
            extras.append(q_raw * Decimal(1000))
        c_str = fmt_rp(c.get("cost"), lang)
        formatted.append((cname, q_str, c_str))

    # Right-align the numbers themselves. A longer unit (ml vs g) should
    # never move the numeric column or the cost to its right.
    quantities = [qty.partition(" ") for _, qty, _ in formatted]
    num_w = max(len(number) for number, _, _ in quantities)
    unit_w = max(len(unit) for _, _, unit in quantities)
    q_w = num_w + 1 + unit_w
    c_w = max(len(x[2]) for x in formatted)
    one_line_ok = all(len(nm) + 1 + q_w + 1 + c_w <= MONO_MAX for nm, _, _ in formatted)
    table_w = MONO_MAX if one_line_ok and any(len(nm) + 1 + q_w + 1 + c_w > MONO_WIDTH for nm, _, _ in formatted) else MONO_WIDTH
    lines: list[str] = []
    if one_line_ok:
        name_w = table_w - q_w - c_w - 2
        for (nm, _, cs), (number, _, unit) in zip(formatted, quantities):
            lines.append(f"{nm:<{name_w}} {number:>{num_w}} {unit:<{unit_w}} {cs:>{c_w}}")
    else:
        for nm, qs, cs in formatted:
            lines.append(nm)
            lines.append(_kv_line(f"  {qs}", cs, table_w))
    lines.append("─" * table_w)
    lines.append(_kv_line(_t(lang, "Total modal", "Total cost", "Jumlah kos"), fmt_rp(cost, lang), table_w))
    if sell_d is not None:
        lines.append(_kv_line(_t(lang, "Harga jual", "Sell price", "Harga jual"), fmt_rp(sell_d, lang), table_w))
    if margin_d is not None:
        lines.append(_kv_line(_t(lang, "Margin kotor", "Gross margin", "Margin kasar"), fmt_pct(margin_d, lang), table_w))

    lead = _t(
        lang,
        f"Modal *{item}* *{fmt_rp(cost, lang)}* per porsi.",
        f"Cost for one *{item}* is *{fmt_rp(cost, lang)}*.",
        f"Kos *{item}*: *{fmt_rp(cost, lang)}* per hidangan.",
    )
    foot = _t(
        lang,
        "_Dihitung dari harga pokok bahan saat ini._",
        "_Based on current ingredient costs._",
        "_Dikira daripada kos bahan semasa._",
    )
    contract = LeadContract(
        allowed_rp=(cost,),
        required_rp=cost,
        allowed_pct=(margin_d,) if margin_d is not None else (),
        allowed_plain=(Decimal(1),),
        polarity="nonneg",
    )
    allowed = collect_allowed_numbers(facts, tuple(extras))
    hint = "Lead with the cost_per_unit of the exact item name in *bold*. Never rename an ingredient to the menu item."
    return ReplySpec(
        fallback_lead=lead,
        block=_mono(lines),
        footnote=foot + also,
        allowed_numbers=allowed,
        lead_contract=contract,
        hint=hint,
    )
