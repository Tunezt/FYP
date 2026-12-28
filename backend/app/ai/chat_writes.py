"""What happens with a change the model picked: book it, ask first, or leave it.

app/ai/write_check.py reads the words. This puts them next to the café's own data: which item,
how much is there now, was this cost written down already, did the message arrive late. Booking
without a question needs all of it to be plain; everything else becomes one question with the
old and the new figure (services/pending_changes.py keeps it until the YA)."""
from __future__ import annotations

import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.composer import resolve_reply_language
from app.ai.reply_format.core import fmt_date, fmt_qty, fmt_rp
from app.ai.write_check import Read, asks, corrects, each_said, figures, part_about, part_with, read_expense, read_stock, says_no, small_talk, words_of
from app.models import Business, Expense, Item, Staff

WRITES = {"correct_stock": "new_quantity", "record_expense": "amount"}


@dataclass
class Plan:
    """Exactly one of: run (the tool may write), change (to be asked), text (nothing is written)."""
    run: bool = False
    change: dict | None = None
    text: str = ""
    asked: bool = False       # `text` asks for what is missing: the next message may complete it
    item_id: str = ""


def lang_of(business: Business, text: str) -> str:
    return "en" if resolve_reply_language(text, getattr(business, "language_preference", "id") or "id") == "en" else "id"


def nothing(lang: str, more: str) -> str:
    return f"{'Nothing was changed.' if lang == 'en' else 'Belum ada yang kucatat.'}\n\n{more}"


async def plan_write(
    session: AsyncSession, business: Business, text: str, call, *, many: bool = False,
    last: dict | None = None, sent: datetime | None = None, others: str = "", waiting: list[dict] = (),
) -> Plan:
    """`many`: one of several things in the message, `others`: the names of the rest. `last`: the turn before (app/ai/memory.py).
    `sent`: when the message was written, if it reached us late. `waiting`: the open list of this number."""
    lang, args = lang_of(business, text), dict(call.args or {})
    if call.name == "correct_stock":
        return await _plan_stock(session, business, text, args, lang, many, last, sent, others, waiting)
    if call.name == "record_expense":
        return await _plan_expense(session, business, text, args, lang, many, last, sent, others, waiting)
    if call.name == "draft_purchase_order":
        return _plan_order(text, args, lang, last, sent)
    return Plan(run=True)


def _completes(last: dict | None) -> str:
    """The message before, when the assistant had just asked to complete it. Any other earlier
    figure counts for nothing: "oke lanjut" does not book yesterday's gas again."""
    return last["said"] if last and last.get("asked") else ""


# ── stock ────────────────────────────────────────────────────────────────────


async def _plan_stock(session, business, text, args, lang, many, last, sent, others, waiting=()) -> Plan:
    from app.ai.tools import _kept_in_stock, _match_items, _same_name
    from app.services.pending_changes import line_named, stock_lines

    query, number, kind = str(args.get("item_name") or "").strip(), args.get("new_quantity"), str(args.get("kind") or "")
    matches = await _match_items(session, query)
    if len(matches) > 1 and not _same_name(matches[0], query):
        matches = await _kept_in_stock(session, matches) or matches
    if len(matches) != 1 and not (matches and _same_name(matches[0], query)):
        if says_no(text) or asks(text):
            return Plan(text=nothing(lang, _example(query, "", lang)))
        return Plan(run=True, asked=True)         # the tool writes nothing here: it asks which item is meant
    item = matches[0]
    part = part_about(text, item.name, number) if many else None
    shelf = Decimal(item.current_stock)
    read = read_stock(part or text, item.name, item.unit, number, kind, shelf)
    if many and says_no(text):
        read = Read("nothing", "no")
    if read.why == "figure" and _completes(last):
        again = read_stock(f"{last['said']}, {text}", item.name, item.unit, number, kind, shelf)
        if again.verdict != "nothing":
            read = again
            read.verdict = "ask"
    if read.verdict == "nothing":
        if read.why == "no" and (booked := await already_booked(session, lang, said=item.name)):
            return Plan(text="\n".join(booked))
        return Plan(text=_stock_text(item, read.why, lang), asked=read.why in ("figure", "unit"))
    line = (await stock_lines(session, [(item, read.mode, read.amount)], unclear=read.unclear))[0]
    listed = line_named(waiting, line) is not None        # then the list is what the owner reads next, so it goes there
    if read.verdict == "sure" and part != "" and sent is None and not listed and (not many or small_talk(text, others)) and not await _could_be_another(session, item, text):
        return Plan(run=True, item_id=str(item.id))
    if listed and corrects(part or text):
        line["fixes"] = True
    now = fmt_qty(item.current_stock, item.unit, lang)
    if Decimal(line["new"]) < 0:
        return Plan(asked=True, text=nothing(lang, f"{await not_that_much(session, line, lang)}\n{_example(item.name, item.unit, lang)}"))
    if Decimal(line["new"]) == Decimal(line["old"]) and not listed:
        name = item.name.lower()
        return Plan(asked=True, text=(
            f"*{item.name}* is already at *{now}*, nothing to change.\n\n_If it came in on top, write: {name} add 5._" if lang == "en" else
            f"Stok *{item.name}* memang sudah *{now}*, tidak ada yang kuubah.\n\n_Kalau maksudnya bertambah, tulis: {name} tambah 5._"))
    return Plan(change=line, item_id=str(item.id))


async def not_that_much(session: AsyncSession, line: dict, lang: str) -> str:
    item = await session.get(Item, uuid.UUID(line["item_id"]))
    now, short = fmt_qty(item.current_stock, item.unit, lang), fmt_qty(Decimal(line["amount"]), item.unit, lang)
    return (f"*{item.name}* stock is only {now}, so {short} can't come off it." if lang == "en" else
            f"Stok *{item.name}* di catatan cuma {now}, jadi tidak bisa dikurangi {short}.")


HOW_TO_CANCEL = {
    "id": "Pengeluaran yang salah bisa dibatalkan di dashboard: buka Keuangan, ketuk barisnya, lalu Batalkan.",
    "en": "A wrong expense can be cancelled on the dashboard: open Finances, tap its row, then Cancel.",
}


async def already_booked(session: AsyncSession, lang: str, *, said: str = "", beside: list[dict] = (), stock: bool = True) -> list[str]:
    """A line for each change of the last hour that is in the books already, and how to put it
    right: the ones `said` names, or the ones booked from the same message as the lines `beside`,
    of which only a part had to be asked. "Telur jangan" about eggs that did change must not hear
    that nothing did."""
    from app.services.pending_changes import booked_lately

    en = lang == "en"
    words = {v for w in words_of(said) for v in (w, w.removesuffix("nya"))}
    # From the moment such a message was taken up until its question was written; the database has a clock of its own.
    spans = [(datetime.fromisoformat(c["since"]) - timedelta(seconds=1), datetime.fromisoformat(c["at"]) + timedelta(seconds=1))
             for c in beside if c.get("since") and c.get("at")]

    def meant(name: str | None, at: datetime) -> bool:
        if any(a <= at <= b for a, b in spans):
            return True
        names = {w for w in words_of(name or "") if len(w) > 1 and not w[0].isdigit()}
        return bool((names - {"beli", "bayar", "buat", "untuk", "nota"}) & words)

    items, costs = await booked_lately(session)
    lines = []
    for item, by, at in items if stock else ():
        if not meant(item.name, at):
            continue
        now, change = Decimal(item.current_stock), ("+" if by > 0 else "") + fmt_qty(by, item.unit, lang)
        before = fmt_qty(now - by, item.unit, lang)
        text = (f"*{item.name}* is already recorded ({change}), it is *{fmt_qty(now, item.unit, lang)}* now." if en else
                f"*{item.name}* tadi sudah kucatat ({change}), sekarang *{fmt_qty(now, item.unit, lang)}*.")
        if now >= by:
            text += (f" If that is wrong, write: *stock {item.name.lower()} is {before}*" if en else
                     f" Kalau salah, tulis: *stok {item.name.lower()} jadi {before}*")
        lines.append(f"- {text}")
    wrong = [e for e in costs if meant(e.description, e.created_at)]
    for e in wrong:
        what = f" ({e.description})" if e.description else ""
        lines.append(f"- The expense of *{fmt_rp(e.amount, lang)}*{what} is already recorded." if en else
                     f"- Pengeluaran *{fmt_rp(e.amount, lang)}*{what} tadi sudah tercatat.")
    if wrong:
        lines[-1] += f" {HOW_TO_CANCEL[lang]}"
    return lines


async def _could_be_another(session, item: Item, text: str) -> bool:
    """"gula jadi 5 kg" with both Gula Aren and Gula Pasir on the shelf: the model chose, the owner did not."""
    from app.services.catalog import made_to_order_item_ids

    said = set(words_of(text))
    mine = set(words_of(item.name))
    made = await made_to_order_item_ids(session)
    others = (await session.execute(select(Item.id, Item.name).where(Item.id != item.id))).all()
    for other_id, name in others:
        theirs = set(words_of(name))
        if other_id in made or not mine & said <= theirs & said:
            continue
        if not mine <= said or (theirs <= said and len(theirs) > len(mine)):
            return True
    return False


def _example(name: str, unit: str, lang: str) -> str:
    name, unit = (name or ("sugar" if lang == "en" else "gula")).lower(), unit or "kg"
    if lang == "en":
        return f"To record it, write for example: *stock {name} is 5 {unit}* or *{name} add 5 {unit}*"
    return f"Kalau mau dicatat, tulis misalnya: *stok {name} jadi 5 {unit}* atau *{name} tambah 5 {unit}*"


def _stock_text(item: Item, why: str, lang: str) -> str:
    en = lang == "en"
    now = fmt_qty(item.current_stock, item.unit, lang)
    present = f"*{item.name}* stock is *{now}*." if en else f"Stok *{item.name}* sekarang *{now}*."
    if why == "no":
        return nothing(lang, present)
    if why == "sold":
        return nothing(lang, "Sales are recorded at the till, and the stock goes down with them." if en
                       else "Penjualan dicatat lewat kasir, stoknya ikut berkurang sendiri.")
    if why == "unit":
        present += f" It is counted in {item.unit}." if en else f" Hitungannya dalam {item.unit}."
    return nothing(lang, f"{present}\n{_example(item.name, item.unit, lang)}")


# ── expenses ─────────────────────────────────────────────────────────────────


async def _plan_expense(session, business, text, args, lang, many, last, sent, others, waiting=()) -> Plan:
    from app.services.pending_changes import cafe_lock, line_named, same_expenses

    amount, what = args.get("amount"), str(args.get("description") or "").strip()
    part = part_about(text, what, amount) if many else None
    scope = (part or part_with(text, amount) or text) if many else text
    goods, staff = await _cafe_words(session)
    read = read_expense(scope, amount, whole=text if many else "", what=what, goods=goods, staff=staff)
    if many and says_no(text):
        read = Read("nothing", "no", amount=read.amount)
    if read.why == "figure" and _completes(last):
        again = read_expense(f"{last['said']} {text}", amount, what=what)
        if again.verdict != "nothing":
            read = again
            read.verdict = "ask"
    listed = line_named(waiting, {"type": "expense", "description": what}) is not None
    if read.why == "repair" and listed and corrects(scope) and part_with(scope, amount):
        read = Read("ask", amount=Decimal(str(amount)), unclear=True)       # not in the books yet: the list is put right
    if read.verdict == "nothing":
        if read.why == "no" and not figures(words_of(scope)) and session is not None and (booked := await already_booked(session, lang, said=what, stock=False)):
            return Plan(text="\n".join(booked))
        return Plan(text=await _expense_text(session, business, read, lang), asked=read.why == "figure")
    if many and not small_talk(text, others):
        read.verdict = "ask"
    if session is None:
        return Plan(run=read.verdict == "sure")
    if read.verdict == "sure" and await _on_our_menu(session, scope):
        read.verdict = "ask"
    await cafe_lock(session, business.id)         # nobody saves the same purchase between this look and the booking
    already = await same_expenses(session, business, read.amount, what)
    if read.verdict == "sure" and part != "" and sent is None and not already:
        return Plan(run=True)
    at = sent
    if read.day == "yesterday":
        at = (sent or datetime.now(timezone.utc)) - timedelta(days=1)
    change = {"type": "expense", "amount": str(read.amount), "category": args.get("category"), "description": what,
              "occurred_at": at.isoformat() if at else None, "day": read.day}
    if read.unclear:
        change["unclear"] = True
    if listed and (read.unclear or corrects(scope)):
        change["fixes"] = True
    if read.sum:
        change["sum"] = f" {read.sum[0]} ".join(fmt_qty(n, "", lang) for n in read.sum[1])
    if already:
        change.update(repeats=expense_name(already[0], business, lang), repeat_ids=[str(e.id) for e in already])
    return Plan(change=change)


async def _cafe_words(session) -> tuple[frozenset, frozenset]:
    """(words of what this café keeps in stock, names of its staff)."""
    from app.services.catalog import made_to_order_item_ids

    if session is None:
        return frozenset(), frozenset()
    made = await made_to_order_item_ids(session)
    items = (await session.execute(select(Item.id, Item.name))).all()
    people = (await session.execute(select(Staff.name))).scalars().all()
    return (frozenset(w for i, name in items if i not in made for w in words_of(name) if len(w) > 1 and not w[0].isdigit()),
            frozenset(w for name in people for w in words_of(name) if len(w) > 2))


async def _on_our_menu(session, text: str) -> bool:
    """"Beli es kopi susu 36rb": what the café makes itself, a guest buys."""
    from app.services.catalog import made_to_order_item_ids

    said = set(words_of(text))
    names = (await session.execute(select(Item.name).where(Item.id.in_(await made_to_order_item_ids(session))))).scalars().all()
    return any(name and set(words_of(name)) <= said for name in names)


def expense_name(e: Expense, business: Business, lang: str) -> str:
    what = f" ({e.description})" if e.description else ""
    day = fmt_date(e.occurred_at.isoformat(), getattr(business, "timezone", None) or "Asia/Jakarta", lang)
    return f"an expense of {fmt_rp(e.amount, lang)}{what} on {day}" if lang == "en" else f"pengeluaran {fmt_rp(e.amount, lang)}{what} tanggal {day}"


async def _expense_text(session, business, read: Read, lang: str) -> str:
    from app.services.pending_changes import recorded_lately

    en = lang == "en"
    example = "To record it, write for example: *bought gas 88,000*" if en else "Kalau mau dicatat, tulis misalnya: *beli gas 88 ribu*"
    if read.why == "income":
        return nothing(lang, "Money coming in can't be recorded from this chat. Sales are recorded at the *POS*. For one that was missed, open *Sales* on the "
                       "dashboard and tap *Record sale from paper slip*." if en else
                       "Uang masuk tidak bisa dicatat dari chat ini. Penjualan dicatat lewat *kasir*. Kalau ada yang terlewat, buka *Penjualan* di dasbor, "
                       "lalu *Catat penjualan dari nota kertas*.")
    if read.why not in ("no", "asks", "repair") or not read.amount or session is None:
        return nothing(lang, example)
    found = await recorded_lately(session, read.amount)
    money = fmt_rp(read.amount, lang)
    if read.why == "repair":
        return nothing(lang, (f"There is {expense_name(found, business, lang)} in the books. " if found else "") +
                       "I can't change a recorded expense from this chat, only add a new one. " + HOW_TO_CANCEL["en"] if en else
                       (f"Di catatan ada {expense_name(found, business, lang)}. " if found else "") +
                       "Pengeluaran yang sudah tercatat tidak bisa kuubah dari chat ini, cuma bisa menambah yang baru. " + HOW_TO_CANCEL["id"])
    if found is None:
        if read.why == "no":
            return nothing(lang, f"There is no {money} expense in the last 7 days either." if en else
                           f"Pengeluaran {money} juga tidak ada di catatan 7 hari terakhir.")
        return nothing(lang, (f"There is no {money} expense in the last 7 days.\n" if en else
                              f"Pengeluaran {money} tidak ada di catatan 7 hari terakhir.\n") + example)
    name = expense_name(found, business, lang)
    if read.why == "no":
        return nothing(lang, f"But {name} is already in the books. I can't remove it from this chat. {HOW_TO_CANCEL['en']}" if en else
                       f"Tapi {name} sudah ada di catatan. Dari chat ini aku tidak bisa menghapusnya. {HOW_TO_CANCEL['id']}")
    return (f"Already recorded: {name}. I added nothing." if en else f"Sudah tercatat: {name}. Tidak ada yang kutambah.")


# ── purchase orders ──────────────────────────────────────────────────────────


def _plan_order(text: str, args: dict, lang: str, last: dict | None, sent: datetime | None) -> Plan:
    said = f"{last['said']}, {text}" if last and last.get("tool") == "draft_purchase_order" else text
    amounts = [l.get("quantity") for l in args.get("lines") or [] if isinstance(l, dict)]
    if not says_no(text) and sent is None and all(each_said([a], said) for a in amounts if a):
        return Plan(run=True)
    if lang == "en":
        return Plan(text="I made no order.\n\nTo make one, write the supplier, the items and how much, for example: *order from Toko Jaya: sugar 10 kg*")
    return Plan(text="Belum ada pesanan yang kubuat.\n\nKalau mau, tulis supplier, barang, dan jumlahnya, misalnya: *pesan ke Toko Jaya: gula 10 kg*")


# ── several at once ──────────────────────────────────────────────────────────


def one_at_a_time(lang: str) -> str:
    return nothing(lang, "Send them one at a time, each with its number." if lang == "en" else "Kirim satu-satu ya, masing-masing dengan angkanya.")


_THINGS = {
    "get_stock": ("stok", "stock"), "get_low_stock": ("barang yang mau habis", "items running low"), "get_sales_summary": ("penjualan", "sales"),
    "compare_periods": ("perbandingan penjualan", "the sales comparison"), "get_profit": ("laba", "profit"), "search_history": ("pencarian nota", "the receipt search"),
    "get_purchase_history": ("riwayat belanja", "purchase history"), "get_supplier_prices": ("harga supplier", "supplier prices"),
    "get_recipe_cost": ("biaya resep", "recipe cost"), "get_shift_summary": ("ringkasan shift", "the shift summary"),
    "get_customer_summary": ("pelanggan", "customers"), "get_promo_performance": ("promo", "promos"),
    "draft_purchase_order": ("pesanan ke supplier", "the supplier order"),
}


def thing_named(call, lang: str) -> str:
    """What one call was about, for "this part I did not do"."""
    args, en = dict(call.args or {}), lang == "en"
    if call.name == "record_expense":
        what = str(args.get("description") or "").strip()
        return ("the expense" if en else "pengeluaran") + (f" {what}" if what else "")
    if call.name == "correct_stock":
        return f"{'the stock change of' if en else 'perubahan stok'} {args.get('item_name') or '?'}"
    name = _THINGS.get(call.name, ("satu hal lagi", "one more thing"))[en]
    of = str(args.get("item_name") or args.get("topic") or "").strip()
    return re.sub(r"\s+", " ", f"{name} {of}").strip()
