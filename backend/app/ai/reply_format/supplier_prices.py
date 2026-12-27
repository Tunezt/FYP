"""Formatter for `get_supplier_prices` (supplier-prices)."""
from __future__ import annotations

from decimal import Decimal
from typing import Any

from app.ai.reply_format.core import (
    LeadContract,
    ReplySpec,
    _cap_first,
    _dec,
    _not_found_spec,
    _t,
    collect_allowed_numbers,
    fmt_date,
    fmt_pct,
    fmt_rp,
    register,
)


def _fmt_change_tag(pct_val: Any, lang: str) -> str:
    d = _dec(pct_val)
    if d is None:
        return ""
    if d > 0:
        return f"↑ {fmt_pct(d, lang)}"
    if d < 0:
        return f"↓ {fmt_pct(abs(d), lang)}"
    return _t(lang, "tetap", "flat", "kekal")


@register("get_supplier_prices")
def format_supplier_prices(facts: dict, _user_message: str, lang: str, tz_name: str) -> ReplySpec | None:
    if facts.get("found") is False:
        if "known_suppliers" in facts:
            return _not_found_spec(str(facts.get("query") or ""), list(facts.get("known_suppliers") or []), "supplier", lang)
        return _not_found_spec(str(facts.get("query") or ""), list(facts.get("known_items") or []), "item", lang)
    prices = facts.get("prices")
    if not isinstance(prices, list):
        return None
    if not prices:
        q = str(facts.get("query") or "").strip()
        lead = _t(
            lang,
            f"Belum ada harga beli *{q}* yang tercatat.",
            f"No purchase price recorded for *{q}* yet.",
            f"Tiada rekod harga belian *{q}* lagi.",
        ) if q else _t(
            lang,
            "Belum ada riwayat harga beli supplier.",
            "No supplier purchase prices recorded yet.",
            "Tiada rekod harga belian pembekal lagi.",
        )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    grouped: dict[str, list[dict]] = {}
    for row in prices:
        grouped.setdefault(str(row.get("item") or "").strip(), []).append(row)
    for rows in grouped.values():
        rows.sort(key=lambda r: (_dec(r.get("last_price")) or Decimal(0), str(r.get("supplier") or "")))

    item_names = sorted(grouped.keys())
    has_multi = any(len(v) > 1 for v in grouped.values())
    allowed = collect_allowed_numbers(facts, (len(item_names), len(prices)))

    if len(item_names) == 1:
        iname = item_names[0]
        rows = grouped[iname]
        best = rows[0]
        unit = str(best.get("unit") or "").strip()
        per = f"/{unit}" if unit else ""
        best_price = _dec(best.get("last_price")) or Decimal(0)
        chg = _dec(best.get("change_pct"))
        contract = LeadContract(
            allowed_rp=(best_price,),
            required_rp=best_price,
            allowed_pct=(chg,) if chg is not None else (),
            polarity="nonneg",
        )
        if len(rows) == 1:
            tag = _fmt_change_tag(chg, lang)
            lead = _t(
                lang,
                f"Harga terakhir *{iname}*: *{fmt_rp(best_price, lang)}{per}*.",
                f"Latest price for *{iname}*: *{fmt_rp(best_price, lang)}{per}*.",
                f"Harga terkini *{iname}*: *{fmt_rp(best_price, lang)}{per}*.",
            )
            meta = [str(best.get("supplier") or ""), fmt_date(best.get("last_bought_at"), tz_name, lang)]
            if tag:
                meta.append(tag)
            sub = "_" + " · ".join(m for m in meta if m) + "_"
            foot = ""
            if best.get("previous_price") is not None:
                prev_s = fmt_rp(best["previous_price"], lang) + per
                foot = _t(lang, f"_Sebelumnya: {prev_s}_", f"_Previous: {prev_s}_", f"_Sebelum ini: {prev_s}_")
            return ReplySpec(fallback_lead=lead, subline=sub, footnote=foot, allowed_numbers=allowed, lead_contract=contract)

        lead = _t(
            lang,
            f"*{iname}* termurah: *{fmt_rp(best_price, lang)}{per}* di {best.get('supplier')}.",
            f"Cheapest *{iname}*: *{fmt_rp(best_price, lang)}{per}* at {best.get('supplier')}.",
            f"*{iname}* termurah: *{fmt_rp(best_price, lang)}{per}* di {best.get('supplier')}.",
        )
        bullets: list[str] = []
        for r in rows:
            tag = _fmt_change_tag(r.get("change_pct"), lang)
            dt = fmt_date(r.get("last_bought_at"), tz_name, lang)
            bits = [str(r.get("supplier") or ""), dt]
            if tag:
                bits.append(tag)
            bullets.append(f"- {fmt_rp(r.get('last_price'), lang)}{per} · " + " · ".join(b for b in bits if b))
        return ReplySpec(fallback_lead=lead, block="\n".join(bullets), allowed_numbers=allowed, lead_contract=contract)

    sections: list[str] = []
    for iname in item_names[:10]:
        rows = grouped[iname]
        if len(rows) == 1:
            r = rows[0]
            unit = str(r.get("unit") or "").strip()
            per = f"/{unit}" if unit else ""
            tag = _fmt_change_tag(r.get("change_pct"), lang)
            dt = fmt_date(r.get("last_bought_at"), tz_name, lang)
            meta = [str(r.get("supplier") or ""), dt]
            if tag:
                meta.append(tag)
            sections.append(f"*{iname}* — {fmt_rp(r.get('last_price'), lang)}{per}\n_" + " · ".join(m for m in meta if m) + "_")
        else:
            sub_lines = [f"*{iname}*"]
            for r in rows:
                per = f"/{r['unit']}" if r.get("unit") else ""
                dt = fmt_date(r.get("last_bought_at"), tz_name, lang)
                tag = _fmt_change_tag(r.get("change_pct"), lang)
                suffix = f" ({tag})" if tag else ""
                price = f"{fmt_rp(r.get('last_price'), lang)}{per}"
                sub_lines.append(f"- {price}" + (f" · {dt}" if dt else ""))
                sub_lines.append(f"  _{r.get('supplier')}{suffix}_")
            sections.append("\n".join(sub_lines))

    lead = _t(
        lang,
        f"Harga beli supplier (*{len(item_names)}* barang).",
        f"Latest supplier prices (*{len(item_names)}* items).",
        f"Harga belian pembekal (*{len(item_names)}* barang).",
    )
    foot_parts: list[str] = []
    if len(item_names) > 10:
        extra = len(item_names) - 10
        foot_parts.append(_t(lang, f"+{extra} barang lainnya", f"+{extra} more items", f"+{extra} barang lain"))
    if has_multi:
        foot_parts.append(
            _t(
                lang,
                "barang dengan beberapa supplier diurutkan dari termurah",
                "multi-supplier items sorted cheapest first",
                "barang dengan beberapa pembekal disusun dari termurah",
            )
        )
    foot = "_" + _cap_first("; ".join(foot_parts)) + "._" if foot_parts else ""
    return ReplySpec(fallback_lead=lead, block="\n\n".join(sections), footnote=foot, lock_lead=True)
