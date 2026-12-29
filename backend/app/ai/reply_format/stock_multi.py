"""Formatter for `get_stock` regular single-item, multi-item, and full-inventory views (stock-multi)."""
from __future__ import annotations

from decimal import Decimal

from app.ai.reply_format.core import (
    MONO_MAX,
    MONO_WIDTH,
    LeadContract,
    ReplySpec,
    _dec,
    _kv_line,
    _kv_table,
    _mono,
    _t,
    collect_allowed_numbers,
    fmt_days_left,
    fmt_num,
    fmt_qty,
    fmt_stock,
    register,
)


def _low(it: dict) -> bool:
    return bool(it.get("below_reorder_threshold") or it.get("running_low"))


def _days_left(it: dict, lang: str) -> str:
    """"±0,5 hari lagi", when that is what makes it low."""
    days = it.get("days_remaining")
    if days is None or not it.get("running_low") or not (_dec(it.get("current_stock")) or 0) > 0:
        return ""
    n = fmt_days_left(days, lang)
    return _t(lang, f"{n} hari lagi", f"{n} {'day' if n == '~1' else 'days'} left", f"{n} hari lagi")


@register("get_stock")
def format_stock_regular_and_multi(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if facts.get("found") is False:
        return None
    items = facts.get("items")
    if not isinstance(items, list) or not items:
        return None
    if len(items) == 1 and items[0].get("made_to_order"):
        return None

    allowed = collect_allowed_numbers(facts, (len(items),))

    if len(items) == 1:
        it = items[0]
        name = str(it.get("name") or "").strip()
        qty_dec = _dec(it.get("current_stock")) or Decimal(0)
        unit = str(it.get("unit") or "")
        qty_s = fmt_stock(qty_dec, unit, lang)
        th = _dec(it.get("reorder_threshold"))
        low = _low(it)
        if low:
            mark = "🔴" if it.get("urgent") else "⚠️"
            lead = _t(
                lang,
                f"{mark} Stok *{name}* tinggal *{qty_s}*.",
                f"{mark} *{name}* is down to *{qty_s}*.",
                f"{mark} Baki *{name}* tinggal *{qty_s}*.",
            )
        else:
            lead = _t(
                lang,
                f"Stok *{name}* masih *{qty_s}*.",
                f"*{name}* has *{qty_s}* left.",
                f"Baki *{name}* masih *{qty_s}*.",
            )
        sub = ""
        left = _days_left(it, lang)
        if low and not it.get("below_reorder_threshold"):
            sub = _t(lang, f"_{left} — perlu restok._", f"_{left} — consider restocking._", f"_{left} — perlu tambah stok._") if left else ""
        elif th is not None and th > 0:
            th_s = fmt_qty(th, unit, lang)
            if low:
                sub = _t(
                    lang,
                    f"_{left}, di bawah batas minimum {th_s} — perlu restok._" if left else f"_Di bawah batas minimum {th_s} — perlu restok._",
                    f"_{left}, below minimum of {th_s} — consider restocking._" if left else f"_Below minimum of {th_s} — consider restocking._",
                    f"_{left}, di bawah paras minimum {th_s} — perlu tambah stok._" if left else f"_Di bawah paras minimum {th_s} — perlu tambah stok._",
                )
            else:
                sub = _t(
                    lang,
                    f"_Batas minimum {th_s} · aman._",
                    f"_Minimum {th_s} · OK._",
                    f"_Paras minimum {th_s} · selamat._",
                )
        if qty_dec <= 0:                    # the word of the stock page and the warnings, not "0 kg"
            return ReplySpec(
                fallback_lead=_t(lang, f"🔴 Stok *{name}* habis.", f"🔴 *{name}* is out of stock.", f"🔴 Baki *{name}* habis."),
                subline=sub, allow_warning=True, lock_lead=True,
            )
        contract = LeadContract(
            allowed_rp=(),
            allowed_plain=(qty_dec, *([_dec(it["days_remaining"])] if left else [])),
            required_plain=qty_dec,
            polarity="nonneg",
        )
        return ReplySpec(
            fallback_lead=lead,
            subline=sub,
            allow_warning=low,
            allowed_numbers=allowed,
            lead_contract=contract,
        )

    # Multiple matching items (2..6): never sum different units; show reorder thresholds too.
    if len(items) <= 6:
        low_names: list[str] = []
        any_th = False
        entries: list[tuple[str, str, str]] = []
        for it in items:
            name = str(it.get("name") or "").strip()
            if it.get("made_to_order"):
                srv = it.get("servings_left")
                val = (
                    (f"~{fmt_num(srv, lang)} srv" if lang == "en" else f"±{fmt_num(srv, lang)} porsi")
                    if srv is not None
                    else "—"
                )
                meta = _t(lang, "dibuat saat dipesan", "made to order", "dibuat bila dipesan")
                entries.append((name, val, meta))
            else:
                unit = str(it.get("unit") or "")
                val = fmt_stock(it.get("current_stock"), unit, lang)
                th = _dec(it.get("reorder_threshold"))
                is_low = _low(it)
                if is_low:
                    low_names.append(name)
                meta = ""
                if th is not None and th > 0:
                    any_th = True
                    th_s = fmt_qty(th, unit, lang)
                    if is_low:
                        meta = _t(lang, f"min. {th_s} · menipis", f"min. {th_s} · LOW", f"min. {th_s} · rendah")
                    else:
                        meta = f"min. {th_s}"
                if left := _days_left(it, lang):
                    meta = f"{left} · {_t(lang, 'menipis', 'LOW', 'rendah')}"
                entries.append((name, val, meta))

        mlines: list[str] = []
        for name, val, meta in entries:
            if len(name) + 1 + len(val) <= MONO_MAX:
                mlines.append(_kv_line(name, val, MONO_WIDTH))
            else:
                mlines.append(name)
                mlines.append(_kv_line("  ", val, MONO_WIDTH))
            if meta:
                mlines.append(f"  {meta}")

        n = len(items)
        if low_names:
            lead = _t(
                lang,
                f"⚠️ *{n} barang cocok* ({len(low_names)} menipis):",
                f"⚠️ *{n} matching items* ({len(low_names)} low):",
                f"⚠️ *{n} barang sepadan* ({len(low_names)} rendah):",
            )
        elif any_th:
            lead = _t(
                lang,
                f"*{n} barang cocok* — semua di atas minimum:",
                f"*{n} matching items* — all above minimum:",
                f"*{n} barang sepadan* — semua atas minimum:",
            )
        else:
            lead = _t(
                lang,
                f"Ada *{n}* barang yang cocok:",
                f"Found *{n}* matching items:",
                f"Ada *{n}* barang yang sepadan:",
            )
        return ReplySpec(
            fallback_lead=lead,
            block=_mono(mlines),
            allow_warning=bool(low_names),
            lock_lead=True,
        )

    # Full inventory snapshot (> 6 items): low first, then first 8 stocked, plus overflow.
    low_list = [i for i in items if not i.get("made_to_order") and _low(i)]
    stocked = [i for i in items if not i.get("made_to_order") and not _low(i)]
    mto_count = sum(1 for i in items if i.get("made_to_order"))
    shown = (low_list + stocked)[:8]
    rows: list[tuple[str, str] | None] = [
        (str(i["name"]), fmt_stock(i.get("current_stock"), str(i.get("unit") or ""), lang)) for i in shown
    ]
    extra = len(low_list) + len(stocked) - len(shown)
    lead = _t(
        lang,
        f"Total *{len(items)}* barang terdata ({len(low_list)} menipis).",
        f"You track *{len(items)}* items ({len(low_list)} low).",
        f"Jumlah *{len(items)}* barang direkod ({len(low_list)} rendah).",
    )
    bits: list[str] = []
    if extra > 0:
        bits.append(_t(lang, f"+{extra} barang stok lain", f"+{extra} more stocked", f"+{extra} barang lain"))
    if mto_count > 0:
        bits.append(_t(lang, f"{mto_count} dibuat saat dipesan", f"{mto_count} made to order", f"{mto_count} dibuat bila dipesan"))
    where = _t(lang, "Lihat semua di halaman Stok.", "See all on the Inventory page.", "Lihat semua di halaman Stok.")
    foot = "_" + (" · ".join(bits) + ". " if bits else "") + where + "_"
    return ReplySpec(fallback_lead=lead, block=_kv_table(rows), footnote=foot, allow_warning=bool(low_list), lock_lead=True)
