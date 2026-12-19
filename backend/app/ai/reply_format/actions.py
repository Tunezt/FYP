"""Formatters for write actions: `correct_stock` (action-stock-fix) and `record_expense`."""
from __future__ import annotations

from app.ai.reply_format.core import (
    ReplySpec,
    _dec,
    _kv_table,
    _not_found_spec,
    _t,
    fmt_qty,
    fmt_rp,
    register,
)


@register("correct_stock")
def format_correct_stock(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if facts.get("ok") is False:
        err = facts.get("error")
        if err == "negative_quantity":
            return ReplySpec(
                fallback_lead=_t(
                    lang,
                    "Stok tidak boleh kurang dari 0.",
                    "Stock can't be below 0.",
                    "Stok tidak boleh kurang daripada 0.",
                ),
                lock_lead=True,
            )
        if err == "item_not_found":
            return _not_found_spec(str(facts.get("query") or ""), list(facts.get("known_items") or []), "item", lang)
        if err == "ambiguous_item":
            cands = list(facts.get("candidates") or [])
            listing = "\n".join(f"{i}. {c}" for i, c in enumerate(cands, 1))
            lead = _t(
                lang,
                "Maksud kamu barang yang mana?",
                "Which item did you mean?",
                "Barang yang mana anda maksudkan?",
            )
            return ReplySpec(fallback_lead=lead, block=listing, lock_lead=True)
        return None
    if not facts.get("ok"):
        return None

    item = str(facts.get("item") or "").strip()
    unit = str(facts.get("unit") or "").strip()
    old_d = _dec(facts.get("old_stock"))
    new_d = _dec(facts.get("new_stock"))
    old_s = fmt_qty(old_d, unit, lang)
    new_s = fmt_qty(new_d, unit, lang)
    lead = _t(
        lang,
        f"✅ Stok *{item}* diperbarui jadi *{new_s}*.",
        f"✅ *{item}* stock updated to *{new_s}*.",
        f"✅ Stok *{item}* dikemas kini kepada *{new_s}*.",
    )
    rows: list[tuple[str, str] | None] = [
        (_t(lang, "Sebelumnya", "Previous", "Sebelum ini"), old_s),
        (_t(lang, "Sekarang", "Now", "Sekarang"), new_s),
    ]
    if old_d is not None and new_d is not None:
        diff = new_d - old_d
        sign = "+" if diff > 0 else ""
        diff_qty = fmt_qty(diff, unit, lang) if diff != 0 else f"0 {unit}".strip()
        rows.append(None)
        rows.append((_t(lang, "Selisih", "Change", "Beza"), f"{sign}{diff_qty}" if diff > 0 else diff_qty))
    minimum = _dec(facts.get("reorder_threshold"))
    status = ""
    if minimum is not None and new_d is not None:
        limit = fmt_qty(minimum, unit, lang)
        if new_d < minimum:
            status = _t(lang, f"⚠️ Stok sudah di bawah batas minimum *{limit}*.",
                        f"⚠️ Stock is below the *{limit}* minimum.",
                        f"⚠️ Stok di bawah paras minimum *{limit}*.")
        elif new_d == minimum:
            status = _t(lang, f"⚠️ Stok tepat di batas minimum *{limit}*.",
                        f"⚠️ Stock is at the *{limit}* minimum.",
                        f"⚠️ Stok pada paras minimum *{limit}*.")
        else:
            status = _t(lang, f"Stok masih di atas batas minimum *{limit}*.",
                        f"Stock is above the *{limit}* minimum.",
                        f"Stok melebihi paras minimum *{limit}*.")
    return ReplySpec(fallback_lead=lead, block=_kv_table(rows, width=26), footnote=status, lock_lead=True)


@register("record_expense")
def format_record_expense(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if facts.get("ok") is False:
        return ReplySpec(
            fallback_lead=_t(
                lang,
                "Jumlah pengeluaran harus lebih dari Rp 0.",
                "Please send a valid expense amount above Rp 0.",
                "Jumlah perbelanjaan mesti melebihi Rp 0.",
            ),
            lock_lead=True,
        )
    if not facts.get("ok"):
        return None
    amt = fmt_rp(facts.get("amount"), lang)
    desc = str(facts.get("description") or "").strip()
    cat = str(facts.get("category") or "").strip()
    lead = _t(
        lang,
        f"✅ Pengeluaran tercatat: *{amt}*.",
        f"✅ Expense recorded: *{amt}*.",
        f"✅ Perbelanjaan direkod: *{amt}*.",
    )
    meta = " · ".join(x for x in (desc, cat) if x)
    sub = f"_{meta}_" if meta else ""
    return ReplySpec(fallback_lead=lead, subline=sub, lock_lead=True)
