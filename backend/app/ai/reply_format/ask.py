"""The question before a change is written: what is there now, and what a YA makes of it.
Fixed text, no model: these figures are exactly the ones that will be booked."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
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
        what = ", ".join(x for x in (str(c.get("description") or "").strip(), c.get("sum")) if x)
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


def _written(c: dict, lang: str, tz_name: str, sent: datetime | None) -> str:
    """" _(kamu tulis kemarin jam 19.40)_" behind a line that waits for over an hour."""
    at = datetime.fromisoformat(c["at"]) if c.get("at") else None
    if at is None or at == sent or datetime.now(timezone.utc) - at < timedelta(hours=1):
        return ""
    return f" _({'you wrote this' if lang == 'en' else 'kamu tulis'} {when_sent(at, tz_name, lang)})_"


def change_question(changes: list[dict], lang: str, tz_name: str, sent: datetime | None = None, notes: list[str] = ()) -> str:
    """`sent`: when the message was written, if it reached us late. `notes`: what is not on the list, and why."""
    en = lang == "en"
    several = len(changes) > 1
    parts = []
    if sent is not None:
        at = when_sent(sent, tz_name, lang)
        parts.append(f"⏰ You wrote this {at}, it only arrived now." if en else f"⏰ Pesan ini kamu tulis {at}, baru sampai sekarang.")
    parts.append("\n".join(
        (f"{n}. " if several else "") + _line(c, lang, tz_name) + _written(c, lang, tz_name, sent) for n, c in enumerate(changes, 1)))
    if sent is not None and any(c.get("mode") == "total" for c in changes):
        parts.append("_If it is different by now, write today's number._" if en else "_Kalau sekarang sudah beda lagi, tulis angka yang sekarang._")
    if any(c.get("unclear") for c in changes if c["type"] == "expense"):
        n = next(n for n, c in enumerate(changes, 1) if c["type"] == "expense" and c.get("unclear"))
        if several:
            parts.append(f"_An expense is money going *out*. If number {n} came *in*, write *{n} no*._" if en else
                         f"_Pengeluaran = uang *keluar*. Kalau nomor {n} itu uang *masuk*, tulis *{n} jangan*._")
        else:
            parts.append("_An expense is money going *out*. If this came *in*, reply *NO*._" if en else
                         "_Pengeluaran = uang *keluar*. Kalau ini uang *masuk*, balas *BATAL*._")
    if any(c.get("unclear") for c in changes if c["type"] == "stock"):
        item = next(c["item"] for c in changes if c["type"] == "stock" and c.get("unclear")).lower()
        parts.append(f"_If it came in on top, write: {item} add 5._" if en else f"_Kalau maksudnya bertambah, tulis: {item} tambah 5._")
    parts += notes
    if several:
        parts.append("Not recorded yet. Reply *YES* to record all of these, or *NO* for none.\n_Only one is wrong? Write *2 no*, or its number and the right figure._"
                     if en else "Belum kucatat. Balas *YA* untuk mencatat semuanya, atau *BATAL* semua.\n_Cuma satu yang salah? Tulis *2 jangan*, atau nomornya dengan angka yang benar._")
    else:
        parts.append("Not recorded yet. Reply *YES* if this is right, or *NO*." if en else "Belum kucatat. Balas *YA* kalau benar, atau *BATAL*.")
    return "\n\n".join(parts)


def _expense(c: dict, lang: str) -> str:
    what = str(c.get("description") or "").strip()
    return f"{'the expense of' if lang == 'en' else 'pengeluaran'} {fmt_rp(Decimal(c['amount']), lang)}" + (f" ({what})" if what else "")


def change_name(changes: list[dict], lang: str) -> str:
    """Short, for "... is not recorded yet"."""
    return ", ".join(
        _expense(c, lang) if c["type"] == "expense" else
        f"{c['item']} {fmt_qty(Decimal(c['old']), '', lang)} → {fmt_qty(Decimal(c['new']), c['unit'], lang)}" for c in changes)


def wish_name(changes: list[dict], lang: str) -> str:
    """The same without the present stock, for a change that will not be made: "Gula Aren +5 kg"."""
    sign = {"added": "+", "used": "-"}
    return ", ".join(
        _expense(c, lang) if c["type"] == "expense" else
        f"{c['item']} {sign.get(c['mode'], '= ')}{fmt_qty(Decimal(c['amount']), c['unit'], lang)}" for c in changes)


def off_the_list(lang: str, *, fixed=(), off=()) -> list[str]:
    """What a new message did to the lines that were there."""
    en = lang == "en"
    heads = []
    if fixed:
        heads.append(f"Okay, changed: {wish_name(fixed, lang)}." if en else f"Oke, kuganti: {wish_name(fixed, lang)}.")
    if off:
        c = off[0]
        now = fmt_qty(Decimal(c["shelf"]), c["unit"], lang)
        heads.append(f"Okay, taken off the list: {wish_name(off, lang)}. *{c['item']}* stays *{now}*." if en else
                     f"Oke, kucoret: {wish_name(off, lang)}. Stok *{c['item']}* tetap *{now}*.")
    return heads


def not_on_the_list(lang: str, *, same=(), gone=(), full=(), old=()) -> list[str]:
    """A line for every change that is not in the question, so that none leaves without a word."""
    en = lang == "en"
    notes = []
    if same:
        name = wish_name(same, lang)
        notes.append(f"_Already on the list, so I did not write it twice: {name}. If it really happened twice, send it again after your YES._" if en else
                     f"_Ini sudah ada di daftar, jadi tidak kutulis dua kali: {name}. Kalau memang dua kali, kirim lagi setelah YA._")
    if gone:
        name = wish_name(gone, lang)
        notes.append(f"⚠️ Not possible any more, the stock has changed: {name}. Write it again with today's number." if en else
                     f"⚠️ Tidak bisa kucatat lagi karena stoknya sudah berubah: {name}. Tulis lagi dengan angka yang sekarang ya.")
    if full:
        name = wish_name(full, lang)
        notes.append(f"⚠️ The list is full, so this is *not on it*: {name}. Answer these first, then send it again." if en else
                     f"⚠️ Daftarnya penuh, jadi ini *belum masuk daftar*: {name}. Jawab dulu yang di atas, lalu kirim lagi ya.")
    if old:
        name = wish_name(old, lang)
        notes.append(f"_You never answered this, so I let it go, nothing was recorded: {name}. Send it again if you still need it._" if en else
                     f"_Ini belum pernah kamu jawab, jadi kulepas dan tidak kucatat: {name}. Kirim lagi kalau masih perlu._")
    return notes
