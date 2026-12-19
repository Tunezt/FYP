"""Formatter for `get_stock` single made-to-order item (stock-mto)."""
from __future__ import annotations

from app.ai.reply_format.core import ReplySpec, _t, fmt_num, register


@register("get_stock")
def format_stock_mto(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    items = facts.get("items")
    if not isinstance(items, list) or len(items) != 1 or not items[0].get("made_to_order"):
        return None
    it = items[0]
    name = str(it.get("name") or "").strip()
    srv = it.get("servings_left")
    lim = str(it.get("limiting_ingredient") or "").strip()

    if srv is None:
        lead = _t(
            lang,
            f"*{name}* dibuat saat dipesan (estimasi porsi belum tersedia).",
            f"*{name}* is made to order (servings estimate unavailable).",
            f"*{name}* dibuat apabila dipesan (anggaran hidangan belum tersedia).",
        )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    lead = _t(
        lang,
        f"*{name}* cukup untuk *±{fmt_num(srv, lang)} porsi*.",
        f"*{name}* — *~{fmt_num(srv, lang)} servings*",
        f"*{name}* cukup untuk *±{fmt_num(srv, lang)} hidangan*.",
    )
    sub = ""
    if lim:
        sub = _t(
            lang,
            f"Bahan pembatas: {lim}",
            f"Limiting ingredient: {lim}",
            f"Bahan penghad: {lim}",
        )
    foot = _t(
        lang,
        "_Dibuat saat dipesan — dihitung dari stok bahan saat ini._",
        "_Made to order — estimated from current ingredient stock._",
        "_Dibuat apabila dipesan — dianggarkan daripada baki bahan semasa._",
    )
    return ReplySpec(fallback_lead=lead, subline=sub, footnote=foot, lock_lead=True)
