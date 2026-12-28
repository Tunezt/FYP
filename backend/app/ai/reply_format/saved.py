"""Formatters for "it is saved" after the owner's YA to a photo: `vision_confirm`
(supplier nota or stock book) and `vision_menu_confirm`.

Always the fixed text: the data is already in the books when this is written, so
it may not wait for a model, fail with one, or be reworded by one."""
from __future__ import annotations

from app.ai.reply_format.core import ReplySpec, _dec, _t, fmt_qty, fmt_rp, register

MAX_LINES = 12


def _capped(lines: list[str], lang: str) -> str:
    if len(lines) <= MAX_LINES:
        return "\n".join(lines)
    more = len(lines) - MAX_LINES
    return "\n".join([*lines[:MAX_LINES], _t(lang, f"_+{more} barang lain_", f"_+{more} more_", f"_+{more} barang lagi_")])


@register("vision_confirm")
def format_vision_confirm(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if not facts.get("saved"):
        return None
    effects = list(facts.get("stock_effects") or [])
    lines = []
    for e in effects:
        now = fmt_qty(_dec(e.get("stock")), str(e.get("unit") or ""), lang)
        if e.get("action") == "added":
            added = fmt_qty(_dec(e.get("added")), str(e.get("unit") or ""), lang)
            lines.append(f"- {e['item']}: +{added}, " + _t(lang, f"jadi *{now}*", f"now *{now}*", f"jadi *{now}*"))
        elif e.get("action") == "set":
            old = fmt_qty(_dec(e.get("old")), str(e.get("unit") or ""), lang)
            lines.append(f"- {e['item']}: {old} → *{now}*")
        else:
            lines.append(f"- {e['item']}: *{now}* " + _t(lang, "(barang baru)", "(new item)", "(barang baru)"))

    sub = ""
    if facts.get("document_type") == "stock_ledger":
        lead = _t(lang, "✅ *Stok sudah diperbarui.*", "✅ *Stock updated.*", "✅ *Stok sudah dikemas kini.*")
    else:
        who = str(facts.get("supplier") or "").strip()
        lead = _t(
            lang,
            f"✅ *Nota {who} sudah dicatat.*" if who else "✅ *Nota sudah dicatat.*",
            f"✅ *Receipt from {who} saved.*" if who else "✅ *Receipt saved.*",
            f"✅ *Resit {who} sudah direkod.*" if who else "✅ *Resit sudah direkod.*",
        )
        if facts.get("expense_recorded") and facts.get("total_amount"):
            total = fmt_rp(facts["total_amount"], lang)
            sub = _t(lang, f"Pengeluaran *{total}*", f"Expense *{total}*", f"Perbelanjaan *{total}*")

    if lines:
        head = "" if facts.get("document_type") == "stock_ledger" else _t(
            lang, "*Stok bertambah*\n", "*Stock added*\n", "*Stok bertambah*\n")
        block = head + _capped(lines, lang)
    else:
        block = _t(lang, "Tidak ada stok yang berubah.", "No stock was changed.", "Tiada stok yang berubah.")

    left_out = [str(x) for x in (facts.get("skipped") or facts.get("not_saved_not_in_item_list") or []) if x]
    foot = ""
    if left_out:
        names = ", ".join(left_out)
        how = str(facts.get("to_add_them") or "") or _t(
            lang, "tambah barangnya di halaman Stok", "add them on the Inventory page", "tambah barangnya di halaman Stok")
        foot = _t(
            lang,
            f"⚠️ Belum masuk stok: {names}.\n_Caranya: {how}._",
            f"⚠️ Not added to stock: {names}.\n_To add them: {how}._",
            f"⚠️ Belum masuk stok: {names}.\n_Caranya: {how}._",
        )
    doubt = ", ".join(str(x) for x in facts.get("left_out_in_doubt") or [])
    if doubt:
        foot = "\n".join(x for x in (foot, _t(
            lang,
            f"⚠️ Belum pasti, jadi tidak diubah: {doubt}.\n_Tulis saja di chat, misalnya: stok gula jadi 5 kg._",
            f"⚠️ Not certain, so not changed: {doubt}.\n_Just type it here, for example: stock sugar is 5 kg._",
            f"⚠️ Belum pasti, jadi tidak diubah: {doubt}.\n_Tulis saja di chat, misalnya: stok gula jadi 5 kg._",
        )) if x)
    return ReplySpec(fallback_lead=lead, subline=sub, block=block, footnote=foot, lock_lead=True)


@register("vision_menu_confirm")
def format_menu_confirm(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if not facts.get("saved"):
        return None
    created = list(facts.get("created") or [])
    n = len(created)
    if not n:
        return ReplySpec(
            fallback_lead=_t(lang, "Semua menu di foto itu sudah ada. Tidak ada yang ditambah.",
                             "Everything in that photo is already on your menu. Nothing was added.",
                             "Semua menu dalam foto itu sudah ada. Tiada yang ditambah."),
            lock_lead=True,
        )
    lines = []
    for c in created:
        sizes = [v for v in c.get("variants") or [] if v]
        tail = f" ({', '.join(sizes)})" if len(sizes) > 1 else ""
        lines.append(f"- {c['item']}{tail}: {fmt_rp(c.get('price'), lang)}")
    unpriced = [str(x) for x in facts.get("unpriced") or []]
    foot = _t(lang, "_Stok awalnya 0. Isi di halaman Stok._", "_Starting stock is 0. Set it on the Inventory page._",
              "_Stok awalnya 0. Isi di halaman Stok._")
    if unpriced:
        names = ", ".join(unpriced)
        foot = _t(lang, f"⚠️ Harganya belum ada: {names}.", f"⚠️ No price yet: {names}.", f"⚠️ Belum ada harga: {names}.") + "\n" + foot
    lead = _t(lang, f"✅ *{n} menu baru* sudah masuk.", f"✅ *{n} new {'item' if n == 1 else 'items'}* added.",
              f"✅ *{n} menu baru* sudah masuk.")
    return ReplySpec(fallback_lead=lead, block=_capped(lines, lang), footnote=foot, lock_lead=True)
