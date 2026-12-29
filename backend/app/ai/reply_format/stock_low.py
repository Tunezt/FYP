"""Formatter for `get_low_stock` (stock-low)."""
from __future__ import annotations

from decimal import Decimal

from app.ai.reply_format.core import (
    ReplySpec,
    _dec,
    _t,
    fmt_days_left,
    fmt_qty,
    fmt_stock,
    register,
)


@register("get_low_stock")
def format_low_stock(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if "at_risk_items" not in facts and "all_clear" not in facts:
        return None
    if facts.get("all_clear"):
        lead = _t(
            lang,
            "✅ *Semua stok aman.*\nBelum ada yang di bawah batas minimum.",
            "✅ *All stock looks good.*\nNothing is below its reorder threshold.",
            "✅ *Semua stok mencukupi.*\nTiada barang di bawah paras minimum.",
        )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    risky = sorted(
        list(facts.get("at_risk_items") or []),
        key=lambda x: (
            not x.get("urgent"),
            x.get("days_remaining") is None,
            x.get("days_remaining") if x.get("days_remaining") is not None else 9999,
            str(x.get("name") or ""),
        ),
    )
    if not risky:
        return None

    if len(risky) == 1:
        r = risky[0]
        mark = "🔴" if r.get("urgent") else "⚠️"
        unit = str(r.get("unit") or "")
        qty_s = fmt_stock(r.get("current_stock"), unit, lang)
        th = _dec(r.get("reorder_threshold"))
        days = r.get("days_remaining")
        th_tag = f" (min. {fmt_qty(th, unit, lang)})" if th is not None and th > 0 else ""

        if days is not None:
            lead = _t(
                lang,
                f"{mark} *{r['name']}* tinggal *{qty_s}* ({fmt_days_left(days, lang)} hr).",
                f"{mark} *{r['name']}* — *{qty_s}* left ({fmt_days_left(days, lang)}d).",
                f"{mark} *{r['name']}* tinggal *{qty_s}* ({fmt_days_left(days, lang)} hr).",
            )
            min_bit = f"min. {fmt_qty(th, unit, lang)} · " if th is not None and th > 0 else ""
            sub = _t(
                lang,
                f"_{min_bit.capitalize()}Satu-satunya yang menipis — stok lainnya aman._" if not min_bit else f"_Batas minimum {fmt_qty(th, unit, lang)} · satu-satunya yang menipis._",
                f"_Minimum {fmt_qty(th, unit, lang)} · only item running low._" if min_bit else "_Only item running low — all other stock is OK._",
                f"_Paras minimum {fmt_qty(th, unit, lang)} · satu-satunya yang rendah._" if min_bit else "_Satu-satunya yang rendah — stok lain mencukupi._",
            )
        elif th_tag:
            lead = _t(
                lang,
                f"{mark} *{r['name']}* tinggal *{qty_s}*{th_tag}.",
                f"{mark} *{r['name']}* — *{qty_s}* left{th_tag}.",
                f"{mark} *{r['name']}* tinggal *{qty_s}*{th_tag}.",
            )
            sub = _t(
                lang,
                "_Satu-satunya barang yang menipis — stok lainnya aman._",
                "_Only item running low — all other stock is OK._",
                "_Satu-satunya barang yang rendah — stok lain mencukupi._",
            )
        else:
            lead = _t(
                lang,
                f"{mark} *{r['name']}* tinggal *{qty_s}*.",
                f"{mark} *{r['name']}* — *{qty_s}* left.",
                f"{mark} *{r['name']}* tinggal *{qty_s}*.",
            )
            sub = _t(
                lang,
                "_Di bawah batas minimum · satu-satunya yang menipis._",
                "_Below reorder threshold · only item running low._",
                "_Di bawah paras minimum · satu-satunya yang rendah._",
            )
        if (_dec(r.get("current_stock")) or 0) <= 0:
            lead = _t(lang, f"{mark} *{r['name']}* habis.", f"{mark} *{r['name']}* is out of stock.", f"{mark} *{r['name']}* habis.")
        return ReplySpec(fallback_lead=lead, subline=sub, allow_warning=True, lock_lead=True)

    lines: list[str] = []
    for r in risky[:10]:
        unit = str(r.get("unit") or "")
        qty_s = fmt_stock(r.get("current_stock"), unit, lang)
        th = _dec(r.get("reorder_threshold"))
        days = r.get("days_remaining")
        if days is not None:
            tag = f"{fmt_days_left(days, lang)}{'d' if lang == 'en' else ' hr'}"
        elif th is not None and th > 0:
            tag = f"min. {fmt_qty(th, unit, lang)}"
        else:
            tag = "min"
        mark = "🔴" if r.get("urgent") else "⚠️"
        lines.append(f"{mark} {r['name']}")
        lines.append(f"_{qty_s} · {tag}_" if (_dec(r.get("current_stock")) or 0) > 0 else f"_{qty_s}_")

    n = len(risky)
    lead = _t(
        lang,
        f"⚠️ Ada *{n}* barang yang perlu restok:",
        f"⚠️ *{n}* items need restocking:",
        f"⚠️ Ada *{n}* barang yang perlu tambah stok:",
    )
    foot = ""
    if n > 10:
        extra = n - 10
        foot = _t(
            lang,
            f"_+{extra} lainnya — lihat semua di halaman Stok._",
            f"_+{extra} more — see all on the Inventory page._",
            f"_+{extra} lagi — lihat semua di halaman Stok._",
        )
    return ReplySpec(
        fallback_lead=lead,
        block="\n".join(lines),
        footnote=foot,
        allow_warning=True,
        lock_lead=True,
    )
