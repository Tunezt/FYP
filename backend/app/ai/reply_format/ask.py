"""The question before a change is written: what is there now, and what a YA makes of it.
Fixed text, no model: these figures are exactly the ones that will be booked."""
from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal
from zoneinfo import ZoneInfo

from app.ai.reply_format.core import fmt_date, fmt_qty, fmt_rp


def when_sent(sent: datetime, tz_name: str, lang: str) -> str:
    """"kemarin jam 19.40" on the café's own clock."""
    zone = ZoneInfo(tz_name or "Asia/Jakarta")
    at, today = sent.astimezone(zone), datetime.now(zone).date()
    clock = f"{at:%H:%M}" if lang == "en" else f"jam {at:%H.%M}"
    days = (today - at.date()).days
    if days == 0:
        return f"at {clock}" if lang == "en" else f"tadi {clock}"
    if days == 1:
        return f"yesterday at {clock}" if lang == "en" else f"kemarin {clock}"
    return f"on {fmt_date(sent.isoformat(), tz_name, lang)} at {clock}" if lang == "en" else f"{fmt_date(sent.isoformat(), tz_name, lang)} {clock}"


def _line(c: dict, lang: str, tz_name: str) -> str:
    en = lang == "en"
    if c["type"] == "expense":
        what = str(c.get("description") or "").strip()
        body = f"*{fmt_rp(Decimal(c['amount']), lang)}*" + (f" ({what})" if what else "")
        day = ""
        if c.get("occurred_at"):
            d = fmt_date(datetime.fromisoformat(c["occurred_at"]).astimezone(timezone.utc).isoformat(), tz_name, lang)
            day = f" on *{d}*" if en else f" untuk tanggal *{d}*"
        elif c.get("day") == "other":
            day = " with today's date" if en else " dengan tanggal hari ini"
        text = f"Record an expense of {body}{day}?" if en else f"Catat pengeluaran {body}{day}?"
        if c.get("repeats"):
            text = (f"⚠️ {c['repeats']} is already recorded.\n{text[:-1]} once more?" if en else
                    f"⚠️ Sudah ada {c['repeats']}.\n{text[:-1]} sekali lagi?")
        return text
    old, new = (fmt_qty(Decimal(c[k]), c["unit"], lang) for k in ("old", "new"))
    amount = fmt_qty(Decimal(c["amount"]), c["unit"], lang)
    if en:
        change = {"added": f"Add {amount}, making it", "used": f"Take off {amount}, making it"}.get(c["mode"], "Change it to")
        return f"*{c['item']}* stock is {old} now. {change} *{new}*?"
    change = {"added": f"Ditambah {amount}, jadi", "used": f"Dikurangi {amount}, jadi"}.get(c["mode"], "Diganti jadi")
    return f"Stok *{c['item']}* sekarang {old}. {change} *{new}*?"


def change_question(changes: list[dict], lang: str, tz_name: str, sent: datetime | None = None) -> str:
    """`sent`: when the message was written, if it reached us late."""
    en = lang == "en"
    parts = []
    if sent is not None:
        at = when_sent(sent, tz_name, lang)
        parts.append(f"⏰ You wrote this {at}, it only arrived now." if en else f"⏰ Pesan ini kamu tulis {at}, baru sampai sekarang.")
    parts.append("\n".join(_line(c, lang, tz_name) for c in changes))
    if sent is not None and any(c.get("mode") == "total" for c in changes):
        parts.append("_If it is different by now, write today's number._" if en else "_Kalau sekarang sudah beda lagi, tulis angka yang sekarang._")
    if any(c.get("unclear") for c in changes):
        item = next(c["item"] for c in changes if c.get("unclear")).lower()
        parts.append(f"_If it came in on top, write: {item} add 5._" if en else f"_Kalau maksudnya bertambah, tulis: {item} tambah 5._")
    parts.append("Not recorded yet. Reply *YES* if this is right, or *NO*." if en else "Belum kucatat. Balas *YA* kalau benar, atau *BATAL*.")
    return "\n\n".join(parts)


def change_name(changes: list[dict], lang: str) -> str:
    """Short, for "... is not recorded yet"."""
    en = lang == "en"
    names = []
    for c in changes:
        if c["type"] == "expense":
            names.append(f"{'the expense of' if en else 'pengeluaran'} {fmt_rp(Decimal(c['amount']), lang)}")
        else:
            names.append(f"{c['item']} {fmt_qty(Decimal(c['old']), '', lang)} → {fmt_qty(Decimal(c['new']), c['unit'], lang)}")
    return ", ".join(names)
