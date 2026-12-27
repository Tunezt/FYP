"""Formatter for `get_purchase_history` (purchase-history)."""
from __future__ import annotations

from decimal import Decimal

from app.ai.reply_format.core import (
    MONO_MAX,
    MONO_WIDTH,
    LeadContract,
    ReplySpec,
    _dec,
    _en_in,
    _kv_line,
    _mono,
    _not_found_spec,
    _period_label,
    _t,
    collect_allowed_numbers,
    fmt_date,
    fmt_rp,
    register,
)

MAX_SHOWN_RECEIPTS = 15


@register("get_purchase_history")
def format_purchase_history(facts: dict, _user_message: str, lang: str, tz_name: str) -> ReplySpec | None:
    if facts.get("found") is False:
        return _not_found_spec(str(facts.get("query") or ""), list(facts.get("known_suppliers") or []), "supplier", lang)
    receipts = facts.get("receipts")
    if not isinstance(receipts, list):
        return None
    label = _period_label(facts.get("period"), facts.get("period_label"), lang)
    supplier = facts.get("supplier")
    if not receipts:
        if supplier:
            lead = _t(
                lang,
                f"Belum ada penerimaan dari *{supplier}* {label}.",
                f"No purchases recorded from *{supplier}* {_en_in(label)}.",
                f"Tiada rekod belian daripada *{supplier}* {label}.",
            )
        else:
            lead = _t(
                lang,
                f"Belum ada penerimaan barang {label}.",
                f"No purchases recorded {_en_in(label)}.",
                f"Tiada rekod belian {label}.",
            )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    total = _dec(facts.get("total_received")) or Decimal(0)
    n = int(facts.get("receipt_count") or len(receipts))
    if supplier:
        lead = _t(
            lang,
            f"Belanja ke *{supplier}* {label}: *{fmt_rp(total, lang)}*.",
            f"Purchases from *{supplier}* {_en_in(label)}: *{fmt_rp(total, lang)}*.",
            f"Belian daripada *{supplier}* {label}: *{fmt_rp(total, lang)}*.",
        )
    else:
        lead = _t(
            lang,
            f"Total belanja {label}: *{fmt_rp(total, lang)}*.",
            f"*{fmt_rp(total, lang)}* in purchases",
            f"Jumlah belian {label}: *{fmt_rp(total, lang)}*.",
        )
    sub = _t(
        lang,
        f"{n} penerimaan",
        f"{n} {'receipt' if n == 1 else 'receipts'}",
        f"{n} resit belian",
    )
    # Leave two lines for the summary above a long receipt list.
    compact = lang == "en" and not supplier
    if compact:
        sub += f" · {label.removeprefix('the ')}"

    shown = receipts[:MAX_SHOWN_RECEIPTS]
    mlines: list[str] = []
    for r in shown:
        sup = str(r.get("supplier") or _t(lang, "Tanpa supplier", "Unknown", "Tanpa pembekal")).strip()
        dt = fmt_date(r.get("received_at"), tz_name, lang)
        lc = int(r.get("lines") or 0)
        lword = ("item" if lc == 1 else "items") if lang == "en" else "item"
        tot = fmt_rp(r.get("total"), lang)
        number = f"#{r['number']} · " if lang == "en" and r.get("number") is not None else ""
        detail = f"{number}{lc} {lword}"
        if supplier:
            if len(f"{dt} · {detail} {tot}") <= MONO_WIDTH:
                mlines.append(_kv_line(f"{dt} · {detail}", tot, MONO_WIDTH))
            else:
                mlines.extend([dt, _kv_line(f"  {detail}", tot, MONO_WIDTH)])
        else:
            head_ln = f"{dt} · {sup}"
            if len(head_ln) <= MONO_MAX:
                mlines.append(head_ln)
            else:
                mlines.extend([dt, sup])
            mlines.append(_kv_line(f"  {detail}", tot, MONO_WIDTH))

    title = (
        _t(lang, f"*{len(shown)} terbaru*", f"*Latest {len(shown)}*", f"*{len(shown)} terkini*")
        if n > MAX_SHOWN_RECEIPTS
        else ""
    )
    block = (f"{title}\n" if title else "") + _mono(mlines)
    foot = ""
    if n > MAX_SHOWN_RECEIPTS:
        extra = n - MAX_SHOWN_RECEIPTS
        foot = _t(
            lang,
            f"_+{extra} penerimaan lain. Sebutkan nama supplier untuk melihat rinciannya._",
            f"_+{extra} more receipts. Name a supplier to see theirs._",
            f"_+{extra} resit lain. Nyatakan nama pembekal untuk lihat butirannya._",
        )
    contract = LeadContract(
        allowed_rp=(total,),
        required_rp=total,
        allowed_plain=(Decimal(n), Decimal(7), Decimal(30)),
        polarity="nonneg",
    )
    allowed = collect_allowed_numbers(facts, (n,))
    hint = "Lead with total_received in *bold*. Do not list receipts."
    return ReplySpec(
        fallback_lead=lead,
        lock_lead=compact,
        subline=sub,
        block=block,
        footnote=foot,
        allowed_numbers=allowed,
        lead_contract=contract,
        hint=hint,
    )
