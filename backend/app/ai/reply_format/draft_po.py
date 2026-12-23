"""Formatter for `draft_purchase_order` (draft-po)."""
from __future__ import annotations

from decimal import Decimal

from app.ai.reply_format.core import (
    ReplySpec,
    _dec,
    _not_found_spec,
    _t,
    fmt_qty,
    fmt_rp,
    register,
)


@register("draft_purchase_order")
def format_draft_po(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if facts.get("drafted") is False:
        reason = facts.get("reason")
        if reason == "supplier_not_found":
            return _not_found_spec(str(facts.get("query") or ""), list(facts.get("known_suppliers") or []), "supplier", lang)
        if reason == "no_valid_lines":
            unk = ", ".join(str(x) for x in (facts.get("unknown_items") or []))
            return _not_found_spec(unk, list(facts.get("known_items") or []), "item", lang)
        return None
    if not facts.get("drafted"):
        return None

    po_num = facts.get("po_number")
    sup = str(facts.get("supplier") or "").strip()
    subtotal = _dec(facts.get("subtotal")) or Decimal(0)
    lines = list(facts.get("lines") or [])
    unknown = list(facts.get("unknown_items") or [])
    unpriced = [line["item"] for line in lines if not line.get("price_known")]

    qlines = [f"> *PO #{po_num} — {sup}*"]
    for l in lines:
        qty_s = fmt_qty(l.get("quantity"), str(l.get("unit") or ""), lang)
        unit = str(l.get("unit") or "").strip()
        if l.get("price_known"):
            per = f"/{unit}" if unit else ""
            qlines.append(f"> - {qty_s} {l['item']} · {fmt_rp(l.get('unit_cost'), lang)}{per}")
        else:
            missing = _t(lang, "harga belum ada", "price unknown", "harga belum ada")
            qlines.append(f"> - {qty_s} {l['item']} · _{missing}_")

    sub_lbl = (
        _t(lang, "Perkiraan subtotal", "Estimated subtotal", "Anggaran subtotal")
        if unpriced
        else "Subtotal"
    )
    if unpriced and len(unpriced) == len(lines):
        qlines.append("> " + _t(lang, "*Subtotal belum bisa dihitung.*", "*Subtotal unavailable.*",
                                  "*Subtotal belum dapat dikira.*"))
    else:
        qlines.append(f"> _{sub_lbl}: {fmt_rp(subtotal, lang)}_")
        if unpriced:
            names = ", ".join(unpriced)
            qlines.append("> " + _t(lang, f"*Belum termasuk {names}.*", f"*Excludes {names}.*",
                                      f"*Tidak termasuk {names}.*"))
    block = "\n".join(qlines)
    if unknown:
        unk_s = ", ".join(str(u) for u in unknown)
        block += "\n\n" + _t(
            lang,
            f"⚠️ _Dilewati (belum ada di daftar barang): {unk_s}_",
            f"⚠️ _Skipped (not in item list): {unk_s}_",
            f"⚠️ _Dilangkau (tiada dalam senarai barang): {unk_s}_",
        )

    lead = _t(
        lang,
        f"✅ Draf PO *#{po_num}* ke *{sup}* siap.",
        f"✅ Draft PO *#{po_num}* for *{sup}* is ready.",
        f"✅ Draf PO *#{po_num}* kepada *{sup}* sedia.",
    )
    foot = _t(
        lang,
        "_Belum dikirim ke supplier — salin daftar di atas untuk dikirim sendiri. Saat barang datang, foto notanya ke chat ini agar stok di halaman Stok ikut bertambah._",
        "_Draft only, not sent yet — copy the list above to send to your supplier. When goods arrive, send a receipt photo here so stock updates._",
        "_Draf sahaja, belum dihantar — salin senarai di atas untuk dihantar kepada pembekal. Apabila barang sampai, hantar foto resit ke sini supaya stok dikemas kini._",
    )
    return ReplySpec(fallback_lead=lead, block=block, footnote=foot, lock_lead=True)
