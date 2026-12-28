"""Formatter for `get_customer_summary` (customers-top)."""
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
    _kv_table,
    _mono,
    _not_found_spec,
    _period_label,
    _t,
    collect_allowed_numbers,
    fmt_date,
    fmt_int,
    fmt_rp,
    register,
)

MAX_SHOWN_CUSTOMERS = 5


@register("get_customer_summary")
def format_customer_summary(facts: dict, _user_message: str, lang: str, tz_name: str) -> ReplySpec | None:
    if facts.get("found") is False:
        return _not_found_spec(str(facts.get("query") or ""), [], "customer", lang)
    customers = facts.get("customers")
    if not isinstance(customers, list):
        return None
    label = _period_label(facts.get("period"), facts.get("period_label"), lang)
    if not customers:
        lead = _t(
            lang,
            f"Belum ada transaksi pelanggan tercatat {label}.",
            f"No customer visits recorded {_en_in(label)}.",
            f"Tiada lawatan pelanggan direkod {label}.",
        )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    allowed = collect_allowed_numbers(facts, (len(customers),))
    if len(customers) == 1:
        c = customers[0]
        pv = int(c.get("period_visits") or 0)
        spend_d = _dec(c.get("period_spend")) or Decimal(0)
        lead = _t(
            lang,
            f"*{c['name']}* belanja *{fmt_rp(spend_d, lang)}* {label}.",
            f"*{c['name']}* spent *{fmt_rp(spend_d, lang)}* {_en_in(label)}.",
            f"*{c['name']}* berbelanja *{fmt_rp(spend_d, lang)}* {label}.",
        )
        rows: list[tuple[str, str] | None] = [
            (_t(lang, "Kunjungan", "Visits", "Lawatan"), f"{fmt_int(pv, lang)}×"),
            (_t(lang, "Saldo poin", "Points", "Baki mata"), fmt_int(c.get("points_balance"), lang)),
            None,
            (_t(lang, "Total belanja", "All-time", "Jumlah belian"), fmt_rp(c.get("total_spent"), lang)),
            (_t(lang, "Total datang", "Total visits", "Jumlah lawatan"), f"{fmt_int(c.get('visits'), lang)}×"),
        ]
        if c.get("last_visit"):
            rows.append((_t(lang, "Terakhir", "Last visit", "Terakhir"), fmt_date(c["last_visit"], tz_name, lang)))
        contract = LeadContract(
            allowed_rp=(spend_d,),
            required_rp=spend_d,
            allowed_plain=(Decimal(pv), Decimal(7), Decimal(30)),
            polarity="nonneg",
            entity_names=(str(c.get("name") or ""),),
        )
        return ReplySpec(fallback_lead=lead, block=_kv_table(rows), allowed_numbers=allowed, lead_contract=contract)

    c0 = customers[0]
    pv0 = int(c0.get("period_visits") or 0)
    spend0 = _dec(c0.get("period_spend")) or Decimal(0)
    lead = _t(
        lang,
        f"Belanja terbanyak {label}: *{c0['name']}* ({pv0} kunjungan).",
        f"Top customer by spend {_en_in(label)}: *{c0['name']}* ({pv0} visits).",
        f"Belanja terbanyak {label}: *{c0['name']}* ({pv0} lawatan).",
    )
    mlines: list[str] = []
    pt_word = _t(lang, "poin", "pts", "mata")
    for idx, c in enumerate(customers[:MAX_SHOWN_CUSTOMERS], 1):
        name = str(c.get("name") or "").strip()
        pv = fmt_int(c.get("period_visits"), lang)
        pts = fmt_int(c.get("points_balance"), lang)
        spend = fmt_rp(c.get("period_spend"), lang)
        mlines.append(f"{idx}. {name}")
        left = f"   {pv}× · {pts} {pt_word}"
        if len(left) + 1 + len(spend) > MONO_MAX:
            left = f"   {pv}× · {pts} pt"
        mlines.append(_kv_line(left, spend, MONO_WIDTH))

    foot = ""
    if len(customers) > MAX_SHOWN_CUSTOMERS:
        extra = len(customers) - MAX_SHOWN_CUSTOMERS
        foot = _t(
            lang,
            f"_+{extra} pelanggan lainnya — lihat semua di halaman Pelanggan._",
            f"_+{extra} more customers — see all on the Customers page._",
            f"_+{extra} pelanggan lain — lihat semua di halaman Pelanggan._",
        )
    contract = LeadContract(
        allowed_rp=(spend0,),
        allowed_plain=(Decimal(pv0), Decimal(1), Decimal(5), Decimal(7), Decimal(30)),
        required_plain=Decimal(pv0),
        polarity="nonneg",
        # The list is ordered by spend, so the first one need not be the most frequent.
        forbidden_labels=(r"\bsering\b", r"\bkerap\b", r"\brajin\b", r"\bfrequent\w*\b", r"\boften\b", r"\bmost visits\b"),
        entity_names=(str(c0.get("name") or ""),),
    )
    hint = "Lead with the customer who SPENT the most and their visit count (with unit 'visits' or 'kunjungan'). Never call them the most frequent. Do not list the rest."
    return ReplySpec(
        fallback_lead=lead,
        block=_mono(mlines),
        footnote=foot,
        allowed_numbers=allowed,
        lead_contract=contract,
        hint=hint,
    )
