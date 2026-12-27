"""Formatter for `get_sales_summary` (sales-today, sales-yesterday, sales-bestsellers)."""
from __future__ import annotations

import re
from decimal import Decimal

from app.ai.reply_format.core import (
    MONO_WIDTH,
    LeadContract,
    ReplySpec,
    _dec,
    _kv_line,
    _mono,
    _period_label,
    _t,
    collect_allowed_numbers,
    fmt_int,
    fmt_num,
    fmt_rp,
    register,
)

_BESTSELLER_RE = re.compile(
    r"\b(laku|terlaris|teratas|best\s*sell\w*|top\s+(?:\d+\s+)?(?:item|menu|seller|product|drink)|favorit|populer|popular|paling banyak|paling laris)\b",
    re.I,
)


def _fmt_top_items_block(top_items: list[dict], lang: str, *, show_header: bool) -> str:
    word = _t(lang, "terjual", "sold", "terjual")
    lines: list[str] = []
    for idx, row in enumerate(top_items[:5], 1):
        name = str(row.get("name") or "").strip()
        qty_s = fmt_num(row.get("quantity"), lang)
        rev_s = fmt_rp(row.get("revenue"), lang)
        lines.append(f"{idx}. {name}")
        lines.append(_kv_line(f"   {qty_s} {word}", rev_s, MONO_WIDTH))
    body = _mono(lines)
    if show_header:
        title = _t(lang, "*Terlaris*", "*Top items*", "*Paling laris*")
        return f"{title}\n{body}"
    return body


@register("get_sales_summary")
def format_sales_summary(facts: dict, user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if "revenue" not in facts and "transactions" not in facts:
        return None
    rev = _dec(facts.get("revenue")) or Decimal(0)
    tx = int(facts.get("transactions") or 0)
    units = _dec(facts.get("units_sold")) or Decimal(0)
    top_items = list(facts.get("top_items") or [])
    label = _period_label(facts.get("period"), facts.get("period_label"), lang)

    if tx == 0 and rev == 0:
        lead = _t(
            lang,
            f"Belum ada penjualan {label} (*Rp 0*).",
            f"No sales yet {label} (*Rp 0*).",
            f"Tiada jualan lagi {label} (*Rp 0*).",
        )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    extras = (len(top_items), abs(units))
    allowed = collect_allowed_numbers(facts, extras)
    is_best = bool(_BESTSELLER_RE.search(user_message or "") and top_items)
    tx_word = ("order" if tx == 1 else "orders") if lang == "en" else "transaksi"
    unit_word = ("item sold" if units == 1 else "items sold") if lang == "en" else "item terjual"

    if is_best:
        t0 = top_items[0]
        q0_dec = _dec(t0.get("quantity")) or Decimal(0)
        r0_dec = _dec(t0.get("revenue")) or Decimal(0)
        q0 = fmt_num(q0_dec, lang)
        lead = _t(
            lang,
            f"Paling laku {label}: *{t0['name']}* ({q0} terjual).",
            f"Top seller {label}: *{t0['name']}* ({q0} sold).",
            f"Paling laris {label}: *{t0['name']}* ({q0} terjual).",
        )
        block = _fmt_top_items_block(top_items, lang, show_header=False)
        foot = _t(
            lang,
            f"_Total {label}: {fmt_rp(rev, lang)} · {fmt_int(tx, lang)} {tx_word}_",
            f"_Total {label}: {fmt_rp(rev, lang)} · {fmt_int(tx, lang)} {tx_word}_",
            f"_Jumlah {label}: {fmt_rp(rev, lang)} · {fmt_int(tx, lang)} {tx_word}_",
        )
        contract = LeadContract(
            allowed_rp=tuple(x for x in (r0_dec, rev) if x is not None),
            allowed_plain=(q0_dec, Decimal(1), Decimal(5), Decimal(7), Decimal(30)),
            required_plain=q0_dec,
            polarity="nonneg",
        )
        hint = "Lead with the #1 best-selling item and its exact quantity sold (never say 'pcs')."
        return ReplySpec(
            fallback_lead=lead,
            block=block,
            footnote=foot,
            forbid_pcs=True,
            allowed_numbers=allowed,
            lead_contract=contract,
            hint=hint,
        )

    lead = _t(
        lang,
        f"Penjualan {label} *{fmt_rp(rev, lang)}*.",
        f"Sales {label}: *{fmt_rp(rev, lang)}*.",
        f"Jualan {label}: *{fmt_rp(rev, lang)}*.",
    )
    sub = f"{fmt_int(tx, lang)} {tx_word}" if tx else _t(lang, "Tidak ada transaksi baru", "No new orders", "Tiada transaksi baru")
    more = fmt_num(abs(units), lang)
    if units > 0:
        sub += f" · {more} {unit_word}"
    elif units < 0 and tx:      # "-3 item terjual" is not something anyone says
        sub += " · " + _t(
            lang,
            f"{more} item lebih banyak dikembalikan daripada terjual",
            f"{more} more {'item' if units == -1 else 'items'} returned than sold",
            f"{more} item lebih banyak dipulangkan daripada terjual",
        )
    elif units < 0:
        sub += " · " + _t(
            lang, f"{more} item dikembalikan", f"{more} {'item' if units == -1 else 'items'} returned", f"{more} item dipulangkan",
        )
    elif tx:
        sub += " · " + _t(
            lang, "item dikembalikan sama banyak dengan yang terjual", "as many items returned as sold",
            "item dipulangkan sama banyak dengan yang terjual",
        )
    refunded = _dec(facts.get("refunds_of_earlier_sales")) or Decimal(0)
    if refunded:
        # Why the figure is lower than the bills of the day, or even below zero.
        sub += "\n" + _t(
            lang,
            f"_Sudah dikurangi refund {fmt_rp(refunded, lang)} dari penjualan sebelumnya_",
            f"_Already less a refund of {fmt_rp(refunded, lang)} for earlier sales_",
            f"_Sudah ditolak bayaran balik {fmt_rp(refunded, lang)} untuk jualan sebelumnya_",
        )
    block = _fmt_top_items_block(top_items, lang, show_header=True) if top_items else ""
    contract = LeadContract(
        allowed_rp=(rev,),
        required_rp=rev,
        allowed_plain=(Decimal(tx), abs(units), Decimal(7), Decimal(30)),
        polarity="nonneg" if rev >= 0 else None,
        forbidden_labels=(r"\buntung\b", r"\bprofit\b", r"\bpengeluaran\b", r"\bperbelanjaan\b", r"\bexpense\w*\b", r"\bhpp\b", r"\bcogs\b"),
    )
    hint = "Lead with the total sales figure for the period in *bold*. Never repeat counts or invent 'pcs'."
    return ReplySpec(
        fallback_lead=lead,
        subline=sub,
        block=block,
        forbid_pcs=True,
        allowed_numbers=allowed,
        lead_contract=contract,
        hint=hint,
    )
