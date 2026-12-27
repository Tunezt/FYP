"""Formatter for `get_shift_summary` (shift-week)."""
from __future__ import annotations

from decimal import Decimal

from app.ai.reply_format.core import (
    ReplySpec,
    _cap_first,
    _dec,
    _en_in,
    _period_label,
    _t,
    fmt_date,
    fmt_rp,
    register,
)

MAX_SHOWN_GAPS = 8


@register("get_shift_summary")
def format_shift_summary(facts: dict, _user_message: str, lang: str, tz_name: str) -> ReplySpec | None:
    shifts = facts.get("shifts")
    if not isinstance(shifts, list):
        return None
    label = _period_label(facts.get("period"), facts.get("period_label"), lang)
    if not shifts:
        lead = _t(
            lang,
            f"Belum ada shift kasir yang ditutup {label}.",
            f"No closed till shifts {_en_in(label)}.",
            f"Tiada syif juruwang yang ditutup {label}.",
        )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    # Cash has no sen: less than one rupiah is exact, as on the Keuangan page.
    off = [s for s in shifts if abs(_dec(s.get("variance")) or Decimal(0)) >= 1]
    ok = [s for s in shifts if abs(_dec(s.get("variance")) or Decimal(0)) < 1]
    total_var = _dec(facts.get("total_variance")) or Decimal(0)
    n = int(facts.get("shift_count") or len(shifts))
    n_off = int(facts.get("off_count") or len(off))

    if not off:
        lead = _t(
            lang,
            f"✅ Semua *{n}* shift {label} pas (*Rp 0* selisih).",
            f"✅ All *{n}* closed shifts {_en_in(label)} balanced (*Rp 0* variance).",
            f"✅ Semua *{n}* syif {label} seimbang (*Rp 0* beza).",
        )
        return ReplySpec(fallback_lead=lead, lock_lead=True)

    lead = _t(
        lang,
        f"⚠️ Selisih kas: *{fmt_rp(total_var, lang, signed=True)}*.",
        f"⚠️ Cash variance: *{fmt_rp(total_var, lang, signed=True)}*.",
        f"⚠️ Beza tunai: *{fmt_rp(total_var, lang, signed=True)}*.",
    )
    sub_period = _cap_first(label.removeprefix("the ")) if lang == "en" else _cap_first(label)
    gap_txt = _t(
        lang,
        f"{n_off} dari {n} shift ada selisih",
        f"{n_off} of {n} shifts had a gap",
        f"{n_off} daripada {n} syif ada beza",
    )
    sub = f"{sub_period} · {gap_txt}"

    rows_txt: list[str] = []
    for s in off[:MAX_SHOWN_GAPS]:
        staff = str(s.get("staff") or "?").strip()
        dt = fmt_date(s.get("closed_at"), tz_name, lang)
        var_s = fmt_rp(s.get("variance"), lang, signed=True)
        note = str(s.get("notes") or "").strip()
        entry = f"- *{staff}* · {dt} — {var_s}"
        if note:
            entry += f"\n_{note}_"
        rows_txt.append(entry)

    foot_parts: list[str] = []
    if n_off > MAX_SHOWN_GAPS:
        extra = n_off - MAX_SHOWN_GAPS
        foot_parts.append(
            _t(
                lang,
                f"+{extra} shift selisih lainnya",
                f"+{extra} more shifts with a gap",
                f"+{extra} syif berbeza lain",
            )
        )
    if n > n_off:
        if n <= 4:
            names = ", ".join(str(s.get("staff") or "?") for s in ok)
            foot_parts.append(_t(lang, f"{names}: pas", f"{names}: balanced", f"{names}: seimbang"))
        else:
            foot_parts.append(
                _t(
                    lang,
                    f"{n - n_off} shift lainnya pas (tanpa selisih)",
                    f"{n - n_off} other shifts balanced",
                    f"{n - n_off} syif lain seimbang",
                )
            )
    foot = "_" + " · ".join(foot_parts) + "._" if foot_parts else ""
    return ReplySpec(
        fallback_lead=lead,
        subline=sub,
        block="\n\n".join(rows_txt),
        footnote=foot,
        allow_warning=True,
        lock_lead=True,
    )
