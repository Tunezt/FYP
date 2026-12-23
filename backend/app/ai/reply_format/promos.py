"""Formatter for `get_promo_performance` (promos-month)."""
from __future__ import annotations

from decimal import Decimal

from app.ai.reply_format.core import (
    LeadContract,
    ReplySpec,
    _dec,
    _en_in,
    _period_label,
    _t,
    collect_allowed_numbers,
    fmt_rp,
    register,
)

MAX_SHOWN_PROMOS = 8


@register("get_promo_performance")
def format_promo_performance(facts: dict, _user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    promos = facts.get("promos")
    if not isinstance(promos, list):
        return None
    label = _period_label(facts.get("period"), facts.get("period_label"), lang)
    if not promos:
        lead = _t(
            lang,
            "Belum ada promo yang tercatat.",
            "No promos recorded yet.",
            "Tiada promosi direkod lagi.",
        )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    active = [p for p in promos if p.get("is_active")]
    total_cost = _dec(facts.get("total_cost")) or Decimal(0)
    allowed = collect_allowed_numbers(facts, (len(promos), len(active)))
    lead = _t(
        lang,
        f"Total biaya promo {label}: *{fmt_rp(total_cost, lang)}*.",
        f"Promo cost {_en_in(label)}: *{fmt_rp(total_cost, lang)}*.",
        f"Jumlah kos promosi {label}: *{fmt_rp(total_cost, lang)}*.",
    )
    if len(promos) == 1:
        active_en = "1 promo active" if active else "1 inactive promo"
    elif len(active) == len(promos):
        active_en = f"{len(active)} promos active"
    else:
        active_en = f"{len(active)} of {len(promos)} promos active"
    sub = _t(
        lang,
        f"{len(active)} aktif dari {len(promos)} promo",
        active_en,
        f"{len(active)} aktif daripada {len(promos)} promosi",
    )

    entries: list[str] = []
    for p in promos[:MAX_SHOWN_PROMOS]:
        name = str(p.get("name") or "").strip()
        is_act = bool(p.get("is_active"))
        apps = int(p.get("applications") or 0)
        tag = "" if is_act else _t(lang, " (nonaktif)", " (inactive)", " (tidak aktif)")
        if is_act and apps == 0:
            detail = _t(lang, "_Jalan, belum dipakai_", "_Running, not used yet_", "_Aktif, belum digunakan_")
        else:
            disc = fmt_rp(p.get("given_away"), lang)
            rev = fmt_rp(p.get("order_revenue"), lang)
            detail = _t(
                lang,
                f"_{apps}× · diskon {disc} · omzet {rev}_",
                f"_{apps}× used · discount {disc} · sales {rev}_",
                f"_{apps}× · diskaun {disc} · jualan {rev}_",
            )
        entries.append(f"*{name}*{tag}\n{detail}")

    foot = ""
    if len(promos) > MAX_SHOWN_PROMOS:
        extra = len(promos) - MAX_SHOWN_PROMOS
        foot = _t(
            lang,
            f"_+{extra} promo lainnya — lihat semua di halaman Promo._",
            f"_+{extra} more promos — see all on the Promos page._",
            f"_+{extra} promosi lain — lihat semua di halaman Promo._",
        )
    contract = LeadContract(
        allowed_rp=(total_cost,),
        required_rp=total_cost,
        allowed_plain=(Decimal(len(active)), Decimal(len(promos)), Decimal(7), Decimal(30)),
        polarity="nonneg",
    )
    hint = (
        "Lead with total_cost in *bold*. Do NOT mention the active promo count in your line "
        "(it is already shown right below). Remember: is_active true means the promo IS running even with 0 uses."
    )
    return ReplySpec(
        fallback_lead=lead,
        subline=sub,
        block="\n\n".join(entries),
        footnote=foot,
        allowed_numbers=allowed,
        lead_contract=contract,
        hint=hint,
    )
