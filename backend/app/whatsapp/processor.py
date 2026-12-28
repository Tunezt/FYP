"""Inbound message processing — runs in the background after the webhook 200.

Pipeline per message:
  resolve business (sender phone vs businesses.owner_phone / extra_owner_numbers;
  a number on several cafes picks one, remembered: wa-gw-5)
  → branch on message.type (text / image / document)
  → reply via the Cloud API
  → persist a request_logs row (raw query, classified intent, latency, status)
"""
import asyncio
import logging
import re
import time
import weakref
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from app.ai.gemini import AiKeyProblem, QuotaExhausted
from app.core.db import plain_session, tenant_session
from app.models import Business, ProcessedMessage, RequestLog
from app.whatsapp.answer_copy import DUPLICATE_HELP, QUOTA_HELP
from app.whatsapp.client import normalize_phone, send_text

logger = logging.getLogger("processor")

# One number's messages are handled one after the other, in the order they came: a "YA"
# typed right behind a photo waits until that photo is read.
_turns: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()
# At most this many messages use the AI at the same time, over all numbers. The till shares
# this process and its ten database connections; a busy chat must not take them.
_ai_slots = asyncio.Semaphore(3)

# fin-n2-photo-before-pick: a photo from a number on several cafes arrives before
# a cafe is picked. One per number is kept (the latest) and read right after the
# pick; it expires after 15 minutes. In memory: a restart inside those minutes
# loses it, and the owner just resends.
_PHOTO_WAIT_SECONDS = 15 * 60
_held_photos: dict[str, tuple[float, dict]] = {}
# The same for the question that made us ask which cafe: answered after the pick, not typed again.
_held_questions: dict[str, tuple[float, dict]] = {}
_GREETING = set("""halo hallo hai hi hello hei hey hy pagi siang sore malam malem selamat assalamualaikum ass p tes test ping bot
    kak min permisi good morning afternoon evening there""".split())
_UNCLEAR = ("Belum jelas yang mana", "Which business did you mean?")

# A message can reach us long after it was written: the gateway passes on what waited while the
# phone or the server was away. Then it is answered for that moment and nothing is written unasked.
_LATE = timedelta(minutes=15)
_DELAYED = timedelta(seconds=30)

# Owners who wrote since the start, with their café's language: the only numbers that may
# get the apology when the lookup itself fails. A number we do not know gets nothing.
_owners_seen: dict[str, str] = {}


def _sent_at(message: dict, arrived: datetime) -> datetime:
    """When the owner wrote it. A gateway from before this field sends no time: then it is now."""
    try:
        return min(datetime.fromtimestamp(int(message["timestamp"]), timezone.utc), arrived)
    except (KeyError, TypeError, ValueError, OverflowError, OSError):
        return arrived


def _worth_keeping(text: str, *, unclear: bool) -> bool:
    """A real question, not "halo" and not a reply to the list that named no cafe."""
    from app.services.owner_numbers import SWITCH_COMMANDS
    from app.services.receipts import classify_reply_keyword, is_thanks

    words = re.findall(r"\w+", text.lower())
    if not words or set(words) <= _GREETING or " ".join(words) in SWITCH_COMMANDS or is_thanks(text) or classify_reply_keyword(text) != "other":
        return False
    return not unclear or len(words) >= 3


def _take_held_photo(phone: str, kept: dict | None = None) -> tuple[float, dict] | None:
    held = (_held_photos if kept is None else kept).pop(phone, None)
    if held is None or time.monotonic() - held[0] > _PHOTO_WAIT_SECONDS:
        return None
    return held


async def _already_processed(message_id: str) -> bool:
    """Meta and the gateway redeliver a webhook they think failed. Each message id
    is claimed in processed_messages before it is handled (p2-12); a redelivery,
    even after a restart, finds the id taken and is skipped. One atomic insert, so
    two deliveries racing each other cannot both win."""
    async with plain_session() as session:
        claimed = (
            await session.execute(
                insert(ProcessedMessage)
                .values(message_id=message_id)
                .on_conflict_do_nothing(index_elements=["message_id"])
                .returning(ProcessedMessage.message_id)
            )
        ).scalar_one_or_none()
    # shortcut: rows are never pruned (one short row per inbound message); add a nightly delete past 30 days if it grows.
    return claimed is None


async def process_webhook_payload(payload: dict) -> None:
    for entry in payload.get("entry", []):
        for change in entry.get("changes", []):
            value = change.get("value", {})
            for message in value.get("messages", []):
                try:
                    await _process_message(message)
                except Exception:
                    logger.exception("Failed processing message %s", message.get("id"))
                    sender = message.get("from", "")
                    if (lang := _owners_seen.get(sender)) is not None:
                        await _apologise(sender, lang)
            # Delivery receipts arrive on the same webhook. Meta answers 200 when
            # it *accepts* a reply; whether it reached the phone is only known
            # here, so a failure must reach the log or it is invisible.
            for status in value.get("statuses", []):
                _log_status(status)


def _log_status(status: dict) -> None:
    state = status.get("status", "?")
    recipient = status.get("recipient_id", "?")
    message_id = status.get("id", "?")
    if state == "failed":
        reasons = "; ".join(
            f"{e.get('code')} {e.get('title', '')}: "
            f"{(e.get('error_data') or {}).get('details') or e.get('message', '')}".strip()
            for e in status.get("errors", [])
        )
        logger.warning("Delivery FAILED to %s (%s): %s", recipient, message_id, reasons or "no reason given")
    else:
        logger.info("Delivery %s to %s (%s)", state, recipient, message_id)


def _lang(business: Business | None) -> str:
    return "en" if (business is not None and getattr(business, "language_preference", "id") == "en") else "id"


def _reply_lang(business: Business | None, text: str | None) -> str:
    """Language for outbound Rupiah formatting and replies: matches the owner's
    question when clearly English or Indonesian/Malay, else the business default."""
    base = getattr(business, "language_preference", "id") if business is not None else "id"
    if text:
        from app.ai.composer import resolve_reply_language

        return "en" if resolve_reply_language(text, base or "id") == "en" else "id"
    return _lang(business)


async def _send(to: str, body: str, lang: str = "id") -> None:
    if lang == "en":
        await send_text(to, body, lang="en")
    else:
        await send_text(to, body)


async def _apologise(to: str, lang: str) -> None:
    """Never raises: it is the last thing a failed message can still do."""
    try:
        await _send(
            to,
            "*I couldn't confirm the result*\n\n"
            "For reports, try again shortly or open the dashboard.\n"
            "Saving a change? *Check the dashboard first* to avoid recording it twice."
            if lang == "en" else
            "*Hasilnya belum bisa kupastikan*\n\n"
            "Untuk laporan, coba lagi sebentar atau buka dasbor.\n"
            "Tadi mencatat sesuatu? *Cek dasbor dulu* agar tidak tercatat dua kali.",
            lang=lang,
        )
    except Exception:
        logger.exception("Failed to send error reply")


def _pick_choices(count: int) -> str:
    if count <= 3:
        return ", ".join(f"*{i}*" for i in range(1, count + 1))
    return f"*1*–*{count}*"


async def _resolve_business(
    sender: str, text: str | None = None, *, photo_held: bool = False
) -> tuple[Business | None, str | None, tuple[str, str] | None]:
    """(business, header, reply). The cafe whose owner_phone, or one of whose
    extra owner numbers (wa-gw-4), is the sender; header None.

    A number on several cafes (wa-gw-5) answers from the one it picked, and the
    header names it on every reply. With no pick yet, or after "ganti toko",
    `reply` carries the list or confirmation and its language. A number
    from that list picks the business."""
    from app.services.owner_numbers import (
        SWITCH_COMMANDS,
        choose_business,
        chosen_business,
        owner_number_filter,
        mark_asked,
        pick_from_reply,
        was_asked,
    )

    phone = normalize_phone(sender)
    async with plain_session() as session:
        found = list(
            (
                await session.execute(
                    select(Business).where(owner_number_filter(phone)).order_by(Business.name, Business.id)
                )
            ).scalars().all()
        )
        if len(found) <= 1:
            return (found[0] if found else None), None, None
        said = " ".join((text or "").lower().split()).rstrip(".")
        current = chosen_business(found, phone)
        if said in SWITCH_COMMANDS:
            choose_business(found, phone, None)
            current = None
        elif current is None and (picked := pick_from_reply(found, said)) is not None:
            choose_business(found, phone, picked)
            if _lang(picked) == "en":
                return None, None, (
                    f"✅ Now using *{picked.name}*.\n"
                    "All questions and photos go to this business.\n\n"
                    "_Type *switch business* anytime to change._", "en"
                )
            return None, None, (
                f"Oke, sekarang pakai data *{picked.name}*.\n"
                "Pertanyaan dan foto nota sekarang masuk ke usaha ini.\n\n"
                "_Ketik *ganti toko* kapan saja untuk pindah._", "id"
            )
        if current is None:
            listing = "\n".join(f"{i}. {b.name}" for i, b in enumerate(found, 1))
            choices = _pick_choices(len(found))
            all_en = all(_lang(b) == "en" for b in found)
            # Only a reply to a list we already showed can be "unclear"; the first message never is.
            is_unclear = bool(said and said not in SWITCH_COMMANDS and was_asked(found, phone))
            mark_asked(found, phone)
            if all_en:
                if photo_held:
                    return None, None, (
                        "📷 *Photo saved — pick a business*\n\n"
                        f"{listing}\n\n"
                        f"Reply {choices}, or the business name and I'll read it right away.\n"
                        "_Type *switch business* anytime to change._", "en"
                    )
                head = _UNCLEAR[1] if is_unclear else "Which business are you using?"
                options = "\n".join(f"*{i}*  {b.name}" for i, b in enumerate(found, 1))
                return None, None, (
                    f"{head}\nReply with the number or name.\n\n"
                    f"{options}\n\n"
                    "_To change later, type *switch business*._", "en"
                )
            if photo_held:
                return None, None, (
                    "📷 *Fotonya kusimpan — ini untuk usaha yang mana?*\n\n"
                    f"{listing}\n\n"
                    f"Balas {choices}, atau nama usahanya, langsung kubaca.\n"
                    "_Ketik *ganti toko* kapan saja untuk pindah._", "id"
                )
            if is_unclear:
                head = f"{_UNCLEAR[0]} — *pilih salah satu:*"
            else:
                head = f"*Pilih usaha dulu*\nNomor ini terhubung ke {len(found)} usaha:"
            return None, None, (
                f"{head}\n\n"
                f"{listing}\n\n"
                f"Balas {choices}, atau nama usahanya.\n"
                "_Ketik *ganti toko* kapan saja untuk pindah._", "id"
            )
        return current, f"🏪 {current.name}", None


async def _process_message(message: dict) -> None:
    arrived = datetime.now(timezone.utc)
    turn = _turns.setdefault(normalize_phone(message.get("from", "")), asyncio.Lock())
    async with turn:
        await _handle_message(message, arrived)


async def _handle_message(message: dict, arrived: datetime, held_since: float | None = None) -> None:
    """`held_since` is set when a photo held before the cafe pick is read again."""
    message_id = message.get("id", "")
    if held_since is None and message_id and await _already_processed(message_id):
        logger.info("Skipping duplicate webhook delivery %s", message_id)
        return

    sender = message.get("from", "")
    msg_type = message.get("type", "")

    # till-7, route A: "STRUK <code>" asks for a receipt, from any number — a
    # customer, who is registered nowhere, or an owner. Answered before the
    # owner lookup so a customer never hears "belum terdaftar" for it.
    if msg_type == "text":
        from app.whatsapp.receipts import answer_receipt_request, receipt_code_in

        code = receipt_code_in(message.get("text", {}).get("body", ""))
        if code is not None:
            intent = await answer_receipt_request(sender, code, send_text)
            logger.info("whatsapp receipt request: %s", intent)
            return

    text = message.get("text", {}).get("body", "") if msg_type == "text" else None
    business, header, pick_reply = await _resolve_business(sender, text, photo_held=(msg_type == "image"))

    if pick_reply is not None:
        # wa-gw-5: a number on several cafes picking one; no cafe's data is read.
        phone = normalize_phone(sender)
        pick_text, pick_lang = pick_reply
        if msg_type == "image":
            another = _take_held_photo(phone) is not None
            _held_photos[phone] = (held_since if held_since is not None else time.monotonic(), message)
            if held_since is not None:
                return  # still no cafe after a reply: the list was just sent, keep waiting quietly
            if another:
                pick_text += (
                    "\n\n⚠️ Only your latest photo is kept. Send the others again after you pick."
                    if pick_lang == "en" else
                    "\n\n⚠️ Yang kusimpan cuma foto terakhir. Foto lainnya kirim ulang setelah pilih ya."
                )
        await _send(sender, pick_text, lang=pick_lang)
        logger.info("Asked %s which cafe to use (type=%s)", sender, msg_type)
        if msg_type != "text":
            return
        if (await _resolve_business(sender))[0] is not None:
            if (asked := _take_held_photo(phone, _held_questions)) is not None:
                await _handle_message(asked[1], arrived, held_since=asked[0])
        elif phone not in _held_questions and _worth_keeping(text or "", unclear=_UNCLEAR[pick_lang == "en"] in pick_text):
            _held_questions[phone] = (time.monotonic(), message)
        if (held := _take_held_photo(phone)) is not None:
            # A real pick reads the photo now; an unclear reply parks it again, same clock.
            await _handle_message(held[1], arrived, held_since=held[0])
        return

    if business is None:
        # Unknown number: no reply at all (owner's decision 2026-11-22). The bot
        # serves the owner only; customers ask the café's own staffed number,
        # and a bot that never writes to strangers keeps the number's ban risk
        # low. No DB log (request_logs RLS requires a business_id).
        logger.info("Ignored message from unregistered number %s (type=%s)", sender, msg_type)
        return

    out_lang = _owners_seen[sender] = _lang(business)
    start, began = time.perf_counter(), datetime.now(timezone.utc)
    if held_since is not None:
        arrived -= timedelta(seconds=time.monotonic() - held_since)
    sent = _sent_at(message, arrived)
    late = sent if arrived - sent > _LATE else None
    raw_query: str | None = None
    intent = "unsupported"
    status = "ok"
    reply: str | None = None

    try:
        if msg_type == "text":
            out_lang = _reply_lang(business, text)
            raw_query = message.get("text", {}).get("body", "")
            written = sent if arrived - sent > _DELAYED else arrived
            intent, reply = await _handle_text(business, raw_query, phone=normalize_phone(sender), arrived=written, late=late)
        elif msg_type == "image":
            intent, reply = await _handle_image(business, message, late=late)
        elif msg_type == "document":
            intent, reply = await _handle_document(business, message, late=late)
        else:
            reply = (
                "*I can't read that message type yet*\n\n"
                "You can send:\n"
                "- Text questions\n"
                "- Receipt, stock-book, or menu photos\n"
                "- Stock Excel files (.xlsx)"
                if out_lang == "en" else
                "*Jenis pesan ini belum bisa kubaca*\n\n"
                "Yang bisa kamu kirim:\n"
                "- Pertanyaan teks\n"
                "- Foto nota, buku stok, atau papan menu\n"
                "- File Excel stok (.xlsx)"
            )
        if reply:
            await _send(sender, f"{header}\n{reply}" if header else reply, lang=out_lang)
    except QuotaExhausted as exc:
        # wa-gw-8: every AI model is out of free quota — say so, never "ada gangguan".
        status = "quota"
        logger.warning("AI quota exhausted (daily=%s) for %s message", exc.daily, msg_type)
        try:
            await _send(sender, quota_reply(exc, lang=out_lang, zone=business.timezone) + _not_saved(msg_type, raw_query, out_lang), lang=out_lang)
        except Exception:
            logger.exception("Failed to send quota reply")
    except AiKeyProblem as exc:
        status = "ai_key"
        try:
            await _send(sender, key_problem_reply(exc, lang=out_lang) + _not_saved(msg_type, raw_query, out_lang), lang=out_lang)
        except Exception:
            logger.exception("Failed to send the AI key reply")
    except Exception:
        status = "error"
        logger.exception("Error handling %s message from %s", msg_type, sender)
        await _apologise(sender, out_lang)

    latency_ms = int((time.perf_counter() - start) * 1000)
    try:
        async with tenant_session(business.id) as session:
            from app.services.receipts import talked_about_something_else

            if (question := (await _waiting(session, business.id, normalize_phone(sender)))[2]) is not None:
                talked_about_something_else(question, began)
            session.add(
                RequestLog(
                    business_id=business.id,
                    channel="whatsapp",
                    path=msg_type,
                    raw_query=raw_query,
                    classified_intent=intent,
                    latency_ms=latency_ms,
                    status=status,
                )
            )
    except Exception:
        logger.exception("Failed to write request log")
    logger.info(
        "whatsapp %s business=%s intent=%s status=%s latency=%dms",
        msg_type,
        business.id,
        intent,
        status,
        latency_ms,
    )


def _not_saved(msg_type: str, text: str | None, lang: str) -> str:
    """Under "the AI is not there": what the owner sent is not in the books."""
    from app.ai.write_check import may_change

    if msg_type == "text" and may_change(text or ""):
        return ("\n\nWhat you just wrote is *not recorded*. Send it again later." if lang == "en" else
                "\n\nYang barusan kamu tulis *belum kucatat*. Kirim lagi nanti ya.")
    if msg_type != "image":
        return ""
    return "\n\nYour photo was not read. Send it again later." if lang == "en" else "\n\nFotonya belum kubaca. Kirim ulang nanti ya."


def key_problem_reply(exc: AiKeyProblem, lang: str = "id") -> str:
    """Google refuses the key or its credit is used up. Sending again never helps, so say
    who has to do what."""
    if lang == "en":
        what = (
            "*The assistant's AI credit has run out*\n\nTop it up in Google AI Studio, under Billing."
            if exc.reason == "credit" else
            "*Google no longer accepts the assistant's AI key*\n\nAsk whoever looks after the system to put in a new Gemini key."
        )
        return f"⚠️ {what} Until then I can't answer.\n\n_The till, stock, receipts and dashboard all keep working._"
    what = (
        "*Saldo AI asisten habis*\n\nIsi ulang di Google AI Studio, bagian Billing."
        if exc.reason == "credit" else
        "*Kunci AI asisten ditolak Google*\n\nMinta yang mengurus sistem memasang kunci Gemini yang baru."
    )
    return f"⚠️ {what} Sebelum itu aku belum bisa menjawab.\n\n_Kasir, stok, struk, dan dasbor tetap jalan seperti biasa._"


_CLOCKS = {"Asia/Jakarta": (7, "WIB"), "Asia/Makassar": (8, "WITA"), "Asia/Jayapura": (9, "WIT")}


def quota_reply(exc: QuotaExhausted, lang: str = "id", zone: str | None = None) -> str:
    """The owner-facing text when the free AI quota is used up. `zone`: the café's, the only clock it names."""
    if exc.daily and exc.resets_at is not None:
        wib = exc.resets_at.astimezone(timezone(timedelta(hours=7)))
        hours, clock = _CLOCKS.get(zone, (0, ""))
        own = exc.resets_at.astimezone(timezone(timedelta(hours=hours)))
        if lang == "en":
            at = f"{own:%H:%M} {clock}" if clock else f"{wib:%H:%M} WIB ({wib + timedelta(hours=1):%H:%M} WITA)"
            return (
                "⚠️ *Today's free AI usage limit reached*\n\n"
                f"Resets around *{at}* — your data is safe.\n"
                "_In the meantime, POS and the dashboard keep working normally._"
            )
        at = f"{own:%H.%M} {clock}" if clock else f"{wib:%H.%M} WIB ({wib + timedelta(hours=1):%H.%M} WITA)"
        return (
            "⚠️ *Asisten mencapai batas pemakaian AI hari ini*\n\n"
            f"Aktif lagi sekitar *{at}* — data kamu aman.\n"
            "_Sementara itu, kasir dan dashboard tetap berjalan normal._"
            f"\n\n{QUOTA_HELP}"
        )
    if lang == "en":
        return (
            "I'm busy. Try again in about *1 minute*.\n\n"
            "For live sales, open *Sales* on the dashboard. The POS still works."
        )
    return (
        "⚠️ *Asisten lagi ramai*\n\n"
        "Banyak permintaan bersamaan — data kamu aman. Coba kirim ulang pesannya sekitar *1 menit* lagi."
    )


def _ledger_prompt(plan: dict, parsed: dict, lang: str = "id") -> str:
    """The stock-book question: which item gets which figure, what is left out and why.
    A plain YA/YES leaves the new names out; YA SEMUA / YES ALL adds them (p2-6)."""
    from app.ai.reply_format.core import fmt_qty

    en = lang == "en"
    parts = ["*What I read from the stock book*" if en else "*Yang kubaca dari buku stok*"]
    lines = []
    for line in plan["lines"]:
        old, new = (fmt_qty(Decimal(line[k]), u, lang) for k, u in (("old", ""), ("new", line["unit"])))
        read = "" if line["name_read"].lower() == line["item"].lower() else f"{line['name_read']} → "
        lines.append(f"- {read}{line['item']}: {old} → *{new}*")
    if lines:
        parts.append("\n".join(lines))
    if plan["doubt"]:
        parts.append(("*Left out, not certain:*\n" if en else "*Kulewati, belum pasti:*\n") + "\n".join(f"❓ {d['name']}: {d['why']}" for d in plan["doubt"]))
    if plan["new"]:
        names = ", ".join(n["name"].strip() for n in plan["new"])
        parts.append(f"⚠️ *Not in your item list yet:* {names}" if en else f"⚠️ *Belum ada di daftar barang:* {names}")
    if parsed.get("ambiguities"):
        parts.append("\n".join(f"⚠️ {a}" for a in parsed["ambiguities"]))
    if plan["new"]:
        parts.append("- Reply *YES* — update existing items only\n- Reply *YES ALL* — add the new items too" if en else
                     "- Balas *YA* — perbarui yang sudah ada saja\n- Balas *YA SEMUA* — sekalian tambah barang baru")
        parts.append("_Spot a mistake? Just type what to fix._" if en else "_Ada yang salah? Tulis saja koreksinya._")
    elif plan["lines"]:
        parts.append("Reply *YES* to save, or type what to fix." if en else "Balas *YA* untuk simpan, atau tulis koreksinya.")
    else:
        parts.append("Nothing here can be saved yet. Type what to fix, or reply *NO*." if en else
                     "Belum ada yang bisa disimpan. Tulis koreksinya, atau balas *BATAL*.")
    return "\n\n".join(parts)


def _confirmation_prompt(parsed: dict, new_items: list[str] = (), lang: str = "id") -> str:
    """`new_items`: names on a stock-book photo not in the item list yet (p2-6).
    A plain YA/YES leaves them out; YA SEMUA / YES ALL adds them as new items."""
    from app.services.receipts import summarize_parse

    if lang == "en":
        header = (
            "*What I read from the stock book*"
            if parsed.get("document_type") == "stock_ledger"
            else "*What I read from the receipt*"
        )
        if new_items:
            return (
                f"{header}\n\n{summarize_parse(parsed, lang='en')}\n\n"
                f"⚠️ *Not in your item list yet:* {', '.join(new_items)}\n\n"
                "- Reply *YES* — update existing items only\n"
                "- Reply *YES ALL* — add the new items too\n\n"
                "_Spot a mistake? Just type what to fix._"
            )
        return (
            f"{header}\n\n{summarize_parse(parsed, lang='en')}\n\n"
            "Reply *YES* to save, or type what to fix."
        )
    header = (
        "*Yang kubaca dari buku stok*"
        if parsed.get("document_type") == "stock_ledger"
        else "*Yang kubaca dari nota*"
    )
    if new_items:
        return (
            f"{header}\n\n{summarize_parse(parsed)}\n\n"
            f"⚠️ *Belum ada di daftar barang:* {', '.join(new_items)}\n\n"
            "- Balas *YA* — perbarui yang sudah ada saja\n"
            "- Balas *YA SEMUA* — sekalian tambah barang baru\n\n"
            "_Ada yang salah? Tulis saja koreksinya._"
        )
    return (
        f"{header}\n\n{summarize_parse(parsed)}\n\n"
        "Balas *YA* untuk simpan, atau tulis koreksinya."
    )


async def _waiting(session, business_id, phone: str | None, *, lock: bool = False) -> tuple[list, object, object]:
    """(photos, change, the one a YA is about now): a photo or a change from the chat, whichever
    was asked last."""
    from app.services.pending_changes import waiting_change
    from app.services.receipts import too_late, waiting_photos

    photos = await waiting_photos(session, business_id, phone, lock=lock)
    change = await waiting_change(session, business_id, phone, lock=lock)
    if change is None or not photos:
        return photos, change, photos[0] if photos else change
    newer = str(change.payload.get("read_out_at")) > str(photos[0].payload.get("read_out_at") or "")
    return photos, change, change if newer and not too_late(change) else photos[0]


async def _question_name(session, pending, lang: str) -> str:
    from app.ai.reply_format.ask import change_name, wish_name
    from app.services.pending_changes import KIND, refresh

    if pending.kind != KIND:
        return _photo_name(pending, lang)
    changes, gone = await refresh(session, pending)
    return ", ".join(x for x in (change_name(changes, lang), wish_name(gone, lang)) if x)


async def _reminder(session, pending, lang: str) -> str:
    name = await _question_name(session, pending, lang)
    name = name[0].upper() + name[1:]
    return (f"{name} is not saved yet: reply *YES* to save it, or *NO*." if lang == "en" else
            f"{name} belum disimpan: balas *YA* untuk menyimpan, atau *BATAL*.")


async def _handle_text(
    business: Business, text: str, phone: str | None = None, arrived: datetime | None = None, late: datetime | None = None
) -> tuple[str, str]:
    """`phone`: the sender, whose last turns with this cafe resolve follow-ups (p2-9)
    and whose questions a YA is about. `arrived`: when the message came in, or was written
    if it was held up on the way. `late`: when it was written, if that is long ago.

    No model is ever asked while a transaction is open: what the owner confirmed is
    saved first, and a slow or dead AI holds nothing a sale needs."""
    from app.ai.reply_format.ask import change_question, not_on_the_list, off_the_list
    from app.ai.router import handle_text as route_text
    from app.ai.vision import revise_parse
    from app.services.pending_changes import KIND, park_change
    from app.services.receipts import asked_again, classify_reply_keyword, is_thanks, read_out_after, too_late, waiting_photos

    lang = _lang(business)
    verdict = classify_reply_keyword(text)
    if late is None and (edited := await _edit_list(business, text, verdict, phone, arrived)):
        return "change_edit", edited
    if verdict != "other":
        return await _answer_question(business, text, verdict, phone, arrived, late)

    said_lang = _reply_lang(business, text)
    async with tenant_session(business.id) as session:
        _, open_list, asked = await _waiting(session, business.id, phone)
        listed = open_list.payload["changes"] if open_list is not None else []
        if asked is not None and (too_late(asked) or read_out_after(asked, arrived)):
            asked = None
        if is_thanks(text):
            en = said_lang == "en"
            if asked is not None:
                asked_again(asked)
                return "thanks", ("You're welcome! " if en else "Sama-sama! ") + await _reminder(session, asked, said_lang)
            return "thanks", "You're welcome! Ask me anything, anytime." if en else "Sama-sama! Kabari aja kalau mau cek yang lain."

    async with _ai_slots:
        if asked is not None and asked.kind != KIND and late is None:
            # Maybe a correction, maybe an unrelated question.
            before = asked.payload["parsed"]
            revision = await revise_parse(before, text, lang="en") if lang == "en" else await revise_parse(before, text)
            if not revision["unrelated"]:
                if before.get("image_sha256"):
                    revision["parsed"] = {**revision["parsed"], "image_sha256": before["image_sha256"]}
                async with tenant_session(business.id) as session:
                    now = await waiting_photos(session, business.id, phone, lock=True)
                    if now and now[0].id == asked.id:  # not answered from another phone meanwhile
                        now[0].payload = {**now[0].payload, "parsed": revision["parsed"]}
                        return "vision_revise", await _read_out(session, business, now[0], lang=lang, revised=True)
            # Unrelated → the photo keeps waiting and the message is answered normally.

        from app.ai import memory

        key = memory.chat_key(phone, business.id) if phone else None
        taken_up = datetime.now(timezone.utc).isoformat()
        async with tenant_session(business.id) as session:
            routed = await route_text(session, business, text, history=memory.recent(key) if key else None, **({"sent": late} if late else {}), **({"waiting": listed} if listed else {}))
            if routed.changes:
                asks = [{**c, "since": taken_up} for c in routed.changes]
                parked = await park_change(session, business.id, phone, asks, said_lang, late)
                notes = not_on_the_list(said_lang, same=parked.same, gone=parked.gone, full=parked.full, old=parked.old)
                heads = off_the_list(said_lang, fixed=parked.fixed, off=parked.off)
                figures = [[(c.get("old"), c.get("new")) for c in cs] for cs in (parked.changes, routed.changes)]
                if heads or notes or figures[0] != figures[1]:               # not just what the answer already asks
                    zone = getattr(business, "timezone", None) or "Asia/Jakarta"
                    question = [change_question(parked.changes, said_lang, zone, late, notes)] if parked.changes else notes
                    routed.reply = routed.reply.removesuffix(routed.question) + "\n\n".join([*heads, *question])
            else:
                *_, still = await _waiting(session, business.id, phone)
                if still is not None and not too_late(still) and not read_out_after(still, arrived):
                    asked_again(still, "reminded")
                    routed.reply += f"\n\n_{await _reminder(session, still, said_lang)}_"
    if key and routed.tool:
        memory.remember(key, text, routed.tool, routed.args, routed.reply, asked=routed.asked)
    return routed.intent, routed.reply


async def _edit_list(business: Business, text: str, verdict: str, phone: str | None, arrived: datetime | None) -> str | None:
    """"Yang telur jangan", "gula aren 6 kg": an answer to one line of the open question. The list
    is shown again; only a YA to that writes anything."""
    from app.ai.answer_edit import read_edit
    from app.ai.chat_writes import already_booked, not_that_much
    from app.ai.reply_format.ask import change_question, not_on_the_list, wish_name
    from app.services.pending_changes import KIND, OF_THE_AMOUNT, with_figures_of_now
    from app.services.receipts import read_out, read_out_after, too_late

    async with tenant_session(business.id) as session:
        *_, asked = await _waiting(session, business.id, phone, lock=True)
        if asked is None or asked.kind != KIND or too_late(asked) or read_out_after(asked, arrived):
            return None
        changes, off = asked.payload["changes"], asked.payload.get("off", [])
        edit = read_edit(text, changes, plain_answer=verdict != "other", just_asked=not asked.payload.get("aside"), off=off)
        if edit is None:
            return None
        lang = asked.payload.get("lang") or _lang(business)
        en = lang == "en"
        zone = getattr(business, "timezone", None) or "Asia/Jakarta"
        dropped = [c for i, c in enumerate(changes) if i in edit.drop]
        kept, fixed = [], []
        for i, c in enumerate(changes):
            if i in edit.drop:
                continue
            if i in edit.amounts:
                # The sum and the "already recorded" were about the old figure, and so was what is sold since.
                c = {**{k: v for k, v in c.items() if k not in (*OF_THE_AMOUNT, "shelf")}, "amount": str(edit.amounts[i])}
                if c["type"] == "stock":
                    c.update(mode="total" if i in edit.totals else c["mode"], unclear=False)
                fixed.append(c)
            kept.append(c)
        fresh, gone = await with_figures_of_now(session, kept)
        heads = []
        if edit.not_there and (booked := await already_booked(session, lang, said=text)):
            read_out(asked, changes=fresh)
            still = "Still waiting for your answer:" if en else "Yang masih menunggu jawabanmu:"
            return "\n\n".join(["\n".join(booked), still, change_question(fresh, lang, zone, notes=not_on_the_list(lang, gone=gone))])
        if edit.not_there:
            heads.append("That is not on the list, so I changed nothing." if en else "Itu tidak ada di daftar, jadi tidak ada yang kuubah.")
        elif edit.unsure:
            heads.append("Which one do you mean? I changed nothing on the list." if en else "Yang mana maksudnya? Daftarnya belum kuubah.")
        elif too_much := [c for c in fixed if any(c is g for g in gone)]:
            heads.append(await not_that_much(session, too_much[0], lang))
            dropped, fixed = [], []
            fresh, gone = await with_figures_of_now(session, changes)
        if heads:
            heads.append(_how_to_answer(changes, lang))
        if dropped:
            heads.append(f"Okay, taken off the list: {wish_name(dropped, lang)}." if en else f"Oke, kucoret: {wish_name(dropped, lang)}.")
        if fixed:
            heads.append(f"Okay, changed: {wish_name(fixed, lang)}." if en else f"Oke, kuganti: {wish_name(fixed, lang)}.")
        notes = not_on_the_list(lang, gone=gone)
        if not fresh:
            await session.delete(asked)
            return "\n\n".join([*heads, *notes, await _nothing_else(session, changes, lang)])
        read_out(asked, changes=fresh, off=off + [c.get("description") or c["item"] for c in dropped])
        return "\n\n".join([" ".join(heads), change_question(fresh, lang, zone, notes=notes)])


async def _nothing_else(session, changes: list[dict], lang: str) -> str:
    """After a no to all that was asked: nothing changed, unless a part of the same message did
    not have to be asked and is in the books already."""
    from app.ai.chat_writes import already_booked

    booked = await already_booked(session, lang, beside=changes)
    if not booked:
        return "Nothing was changed." if lang == "en" else "Tidak ada yang berubah."
    return "\n".join(["From the same message this *was* recorded:" if lang == "en" else "Dari pesan yang sama, ini *sudah* tercatat:", *booked])


def _how_to_answer(changes: list[dict], lang: str) -> str:
    """One short example of an answer that is understood."""
    if len(changes) > 1:
        return "One at a time please, for example *2 no*." if lang == "en" else "Satu-satu ya, misalnya *2 jangan*."
    c = changes[0]
    example = f"{c['item'].lower()} 5 {c['unit']}" if c["type"] == "stock" else f"{c.get('description') or 'gas'} 60 {'k' if lang == 'en' else 'ribu'}"
    return f"Write for example *{example}*." if lang == "en" else f"Tulis misalnya *{example}*."


async def _answer_question(
    business: Business, text: str, verdict: str, phone: str | None, arrived: datetime | None, late: datetime | None
) -> tuple[str, str]:
    """YA / BATAL for whatever was asked last: a photo, or a change from the chat. First the
    reasons not to act on it yet."""
    from app.ai.reply_format.ask import when_sent
    from app.services.pending_changes import KIND, cafe_lock
    from app.services.receipts import asked_again, is_weak_yes, read_out_after, too_late

    lang = _lang(business)
    en = lang == "en"
    async with tenant_session(business.id) as session:
        if verdict != "deny":
            await cafe_lock(session, business.id)       # two phones saying YA to the same nota: one after the other
        photos, change, pending = await _waiting(session, business.id, phone, lock=True)
        weak = verdict != "deny" and is_weak_yes(text)
        if pending is not None and pending.kind == KIND and weak and too_late(pending):
            pending = None
        if pending is None and weak:
            return "nothing_waiting", "Okay. Ask me anything, anytime." if en else "Oke. Kabari aja kalau mau cek yang lain."
        if pending is None:
            return "nothing_waiting", (
                "Okay. Nothing is waiting for your answer right now."
                if en else "Oke. Lagi nggak ada yang menunggu jawabanmu."
            )
        of_chat = pending.kind == KIND
        if of_chat:
            lang = pending.payload.get("lang") or lang
            en = lang == "en"

        if (verdict != "deny" or late is not None) and read_out_after(pending, arrived):
            asked_again(pending)
            if of_chat:
                return "vision_unseen", (
                    "Your reply came in before this question. " if en else "Balasanmu masuk sebelum pertanyaan ini. ") + await _reminder(session, pending, lang)
            return "vision_unseen", (
                "Your reply came in before I finished reading this photo. Check what I read above, then reply *YES* again."
                if en else "Balasanmu masuk sebelum foto ini selesai kubaca. Cek dulu yang kubaca di atas, lalu balas *YA* sekali lagi."
            )
        if verdict != "deny":
            head = ""
            if late is not None:
                at = when_sent(late, getattr(business, "timezone", None) or "Asia/Jakarta", lang)
                head = (f"⏰ You wrote this reply {at}, it only arrived now, so *nothing has been saved yet*. Check once more:" if en else
                        f"⏰ Balasan ini kamu tulis {at}, baru sampai sekarang, jadi *belum disimpan*. Cek sekali lagi ya:")
            elif too_late(pending) and of_chat:
                head = ("⏰ This question is over an hour old, so *nothing has been saved yet*. Check once more:" if en else
                        "⏰ Pertanyaan ini sudah lewat satu jam, jadi *belum dicatat*. Cek sekali lagi ya:")
            elif too_late(pending):
                head = ("⏰ This photo waited over an hour, so *it has not been saved yet*. Check it once more:" if en else
                        "⏰ Foto ini sudah lewat satu jam, jadi *belum disimpan*. Cek sekali lagi ya:")
            if head:
                return "vision_late", f"{head}\n\n{await _read_out(session, business, pending, lang=lang)}"
            aside = pending.payload.get("aside")
            if aside == "silent" or aside and weak:
                asked_again(pending)
                return "vision_remind", await _reminder(session, pending, lang)
        if of_chat:
            intent, reply = await _answer_change(session, business, text, verdict, pending, lang)
            facts, saved = None, intent == "change_confirm"
            if not saved and verdict != "deny":
                return intent, reply
        else:
            again = None if verdict == "deny" else await _no_longer_true(session, business, pending, lang)
            if again:
                return "vision_changed", again
            intent, facts = await _answer_photo(session, business, verdict, pending)
            reply = ""
    # Saved. Nothing below can undo it, so nothing below may sound as if it did.

    from app.ai.composer import compose_reply
    from app.services.receipts import embed_saved

    if not reply and facts is None:
        reply = (
            "Cancelled — nothing was saved. Send the photo again whenever you'd like to retry."
            if en else "Oke, dibatalkan — nggak ada yang disimpan. Kirim ulang fotonya kalau mau coba lagi."
        )
    elif not reply:
        reply = await compose_reply(business, text, intent, facts)
        if facts.get("receipt_id"):
            _later(embed_saved(business.id, facts["receipt_id"]))
    if len(photos) + (change is not None) > 1:
        async with tenant_session(business.id) as session:
            photos, change, _ = await _waiting(session, business.id, phone, lock=True)
            if photos and not of_chat:
                left = len(photos)
                head = (
                    f"📷 *{left} more photo{'s' if left > 1 else ''} waiting.* This one is next:"
                    if en else f"📷 *Masih ada {left} foto lagi.* Berikutnya:"
                )
                reply = f"{reply}\n\n{head}\n\n{await _read_out(session, business, photos[0], lang=lang)}"
            elif photos or change is not None and not too_late(change):
                head = "*Still waiting for your answer:*" if en else "*Ini masih menunggu jawabanmu:*"
                reply = f"{reply}\n\n{head}\n\n{await _read_out(session, business, photos[0] if photos else change, lang=lang)}"
    return intent, reply


async def _answer_change(session, business: Business, text: str, verdict: str, pending, lang: str) -> tuple[str, str]:
    """A YA or a no to the changes from the chat. One whose figures in the question are no longer
    true is not written but asked again with the ones of now; the others are written."""
    from app.ai.chat_writes import expense_name
    from app.ai.composer import compose_reply
    from app.ai.reply_format.ask import change_name, change_question, not_on_the_list, wish_name
    from app.services.pending_changes import same_expenses, with_figures_of_now, write_changes
    from app.services.receipts import read_out

    en = lang == "en"
    changes = [dict(c) for c in pending.payload["changes"]]
    if verdict == "deny":
        await session.delete(pending)
        rest = await _nothing_else(session, changes, lang)
        names = f": {wish_name(changes, lang)}" if len(changes) > 1 or "\n" in rest else ""
        if "\n" in rest:
            return "change_deny", f"Okay, not done{names}.\n\n{rest}" if en else f"Oke, tidak jadi{names}.\n\n{rest}"
        return "change_deny", f"Okay{names}, nothing was changed." if en else f"Oke, tidak jadi{names}. {rest}"
    stale = []
    for c in changes:
        if c["type"] == "expense":
            already = await same_expenses(session, business, Decimal(c["amount"]), c.get("description"))
            ids = [str(e.id) for e in already]
            if not set(ids) <= set(c.get("repeat_ids", [])):        # one the question did not know of
                c.update(repeats=expense_name(already[0], business, lang), repeat_ids=ids)
                stale.append(c)
    written, left = await write_changes(session, business, [c for c in changes if c not in stale])
    done = ""
    if len(written) > 3:
        lines = "\n".join(f"{n}. {name[0].upper()}{name[1:]}" for n, name in enumerate(
            (change_name([{**c, "old": str(facts.get("old_stock")), "new": str(facts.get("new_stock"))}], lang) for c, _, facts in written), 1))
        done = (f"✅ *All recorded ({len(written)}):*\n" if en else f"✅ *Sudah dicatat ({len(written)}):*\n") + lines
    elif written:
        done = "\n\n".join([await compose_reply(business, text, tool, facts, fixed=True) for _, tool, facts in written])
    if len(written) == len(changes):
        await session.delete(pending)
        return "change_confirm", done
    fresh, gone = await with_figures_of_now(session, [c for c in changes if c in stale or c in left])
    if not fresh and not done:
        await session.delete(pending)
        return "change_gone", (
            "*Nothing was recorded.* The stock has changed since I asked. Write it again with today's number."
            if en else "*Belum ada yang kucatat.* Stoknya sudah berubah sejak kutanya. Tulis lagi dengan angka yang sekarang ya."
        )
    notes = not_on_the_list(lang, gone=gone)
    if not fresh:
        await session.delete(pending)
        return "change_confirm", "\n\n".join([done, *notes])
    read_out(pending, changes=fresh)
    if done:
        head = "⚠️ This changed since I asked, so it is *not recorded yet*:" if en else "⚠️ Yang ini berubah sejak kutanya, jadi *belum kucatat*:"
    else:
        head = ("⚠️ Something changed since I asked, so *nothing was recorded yet*:" if en else
                "⚠️ Ada yang berubah sejak kutanya, jadi *belum kucatat*:")
    question = change_question(fresh, lang, getattr(business, "timezone", None) or "Asia/Jakarta", notes=notes)
    return "change_asked_again", "\n\n".join(x for x in (done, head, question) if x)


async def _no_longer_true(session, business: Business, pending, lang: str) -> str | None:
    """What was read out may be overtaken: the same nota saved from another phone, the stock
    corrected meanwhile. Then it is shown again, with what is true now, and asked once more."""
    from app.services.pending_changes import settle
    from app.services.receipts import repeat_of

    en = lang == "en"
    payload = pending.payload
    if pending.kind == "stock_import":
        if payload.get("plan") is not None and await settle(session, payload["plan"]["lines"]) is not None:
            return None
        head = ("⚠️ The stock changed since I read this out, so *nothing was saved yet*. Check again:" if en else
                "⚠️ Stoknya berubah sejak kubacakan, jadi *belum disimpan*. Cek lagi ya:")
    elif pending.kind in ("goods_receipt", "receipt"):
        repeat = await repeat_of(session, payload["parsed"], lang)
        if repeat is None or set(repeat[0]) <= set(payload.get("warned", [])):
            return None
        head = ("⚠️ *Not saved yet:* this purchase was recorded in the meantime. Check again:" if en else
                "⚠️ *Belum disimpan:* belanja ini sudah dicatat duluan. Cek lagi ya:")
    else:
        return None
    return f"{head}\n\n{await _read_out(session, business, pending, lang=lang)}"


async def _answer_photo(session, business: Business, verdict: str, pending) -> tuple[str, dict | None]:
    """YA / YA SEMUA / BATAL for this photo: (intent, facts of what was saved)."""
    from app.services.receipts import commit_parse, discard_pending

    payload = pending.payload
    if verdict == "deny":
        intent, facts = "vision_deny", None
    elif pending.kind == "menu_draft":
        # Menu photo (M5-T5): new products become items with variants.
        from app.services.menu_draft import confirm_menu_draft

        intent, facts = "vision_menu_confirm", await confirm_menu_draft(session, business, payload["draft"])
    elif pending.kind == "goods_receipt":
        # Supplier invoice (M5-T4): the matched lines become a goods
        # receipt; questions were skipped and are named in the reply.
        from app.services.invoice_draft import confirm_draft

        intent, facts = "vision_confirm", await confirm_draft(session, business, payload["draft"], payload["image_path"], payload["parsed"])
    else:
        intent, facts = "vision_confirm", await commit_parse(
            session, business, payload["parsed"], payload["image_path"], add_new_items=verdict == "confirm_all", plan=payload.get("plan"),
        )
    await discard_pending(session, pending)
    return intent, facts


_running: set[asyncio.Task] = set()


def _later(coro) -> None:
    """Runs after the reply is out; the owner does not wait for it."""
    task = asyncio.create_task(coro)
    _running.add(task)
    task.add_done_callback(_running.discard)


async def _read_out(session, business: Business, pending, lang: str = "id", *, revised: bool = False) -> str:
    """What this photo says, matched against today's item list, and the question that goes with it."""
    from app.services.pending_changes import KIND, with_figures_of_now
    from app.services.receipts import ledger_plan, needs_confirmation, read_out, repeat_of

    if pending.kind == KIND:
        from app.ai.reply_format.ask import change_question, not_on_the_list

        changes, gone = await with_figures_of_now(session, pending.payload["changes"])
        if not changes:
            await session.delete(pending)
            return ("The stock has changed too much since then. Write it again with today's number." if lang == "en" else
                    "Stoknya sudah jauh berubah sejak itu. Tulis lagi dengan angka yang sekarang ya.")
        read_out(pending, changes=changes)
        return change_question(changes, lang, getattr(business, "timezone", None) or "Asia/Jakarta", notes=not_on_the_list(lang, gone=gone))
    parsed = pending.payload["parsed"]
    if pending.kind == "menu_draft":
        from app.services.menu_draft import build_menu_draft

        draft = await build_menu_draft(session, business, parsed)
        read_out(pending, draft=draft)
        return _menu_draft_prompt(draft, lang=lang, revised=revised)
    if pending.kind == "goods_receipt":
        from app.services.invoice_draft import build_draft

        draft = await build_draft(session, business, parsed)
        repeat = await repeat_of(session, parsed, lang)
        read_out(pending, draft=draft, warned=repeat[0] if repeat else [])
        return await _draft_prompt_with_duplicate(session, parsed, draft, lang=lang, revised=revised, typed=repeat[1] if repeat else None,
                                                  tz_name=business.timezone)
    if pending.kind == "stock_import":
        plan = await ledger_plan(session, parsed, lang)
        read_out(pending, plan=plan)
        prompt = _ledger_prompt(plan, parsed, lang)
    else:
        repeat = await repeat_of(session, parsed, lang)
        read_out(pending, warned=repeat[0] if repeat else [])
        prompt = _confirmation_prompt(parsed, lang=lang) + (f"\n\n{repeat[1]}" if repeat else "")
    if needs_confirmation(parsed) and not revised:
        warn = "⚠️ Some parts were hard to read — please double-check.\n\n" if lang == "en" else "⚠️ Ada bagian yang kurang jelas, tolong dicek.\n\n"
        prompt = warn + prompt
    return prompt


async def _park(business: Business, parsed: dict, image_path: str, phone: str | None, kind: str | None) -> str:
    """A photo that was read joins the sender's queue. Read out at once when nothing is
    before it; otherwise the owner hears that it is safe and what to answer first."""
    from app.services.receipts import asked_again, create_pending, discard_pending, too_late, waiting_photos

    lang = _lang(business)
    en = lang == "en"
    async with tenant_session(business.id) as session:
        note = ""
        waiting = []
        for old in await waiting_photos(session, business.id, phone, lock=True):
            if too_late(old):
                await discard_pending(session, old)
                note = (
                    "\n\n_An earlier photo you never answered was not saved. Send it again if you still need it._"
                    if en else "\n\n_Foto sebelumnya yang belum kamu jawab tidak disimpan. Kirim ulang kalau masih perlu._"
                )
            else:
                waiting.append(old)
        digest = parsed.get("image_sha256")
        again = next((w for w in waiting if digest and w.payload["parsed"].get("image_sha256") == digest), None)
        if again is None:
            again = await create_pending(session, business, parsed, image_path, kind=kind, phone=phone)
            waiting.append(again)
        if waiting[0] is again:
            return await _read_out(session, business, again, lang=lang) + note
        *_, asked = await _waiting(session, business.id, phone, lock=True)       # a YA now is about this one
        asked_again(asked)
        first = await _question_name(session, asked, lang)
        mine = _photo_name(again, lang)
        return (
            f"📷 {mine} is read and *waiting its turn*. Nothing is saved yet.\n\n"
            f"First answer {first}: reply *YES*, *CANCEL*, or type a correction. After that I'll show {'this one' if asked is waiting[0] and len(waiting) == 2 else 'the photos one by one'}."
            if en else
            f"📷 {mine} sudah kubaca dan *menunggu giliran*. Belum ada yang disimpan.\n\n"
            f"Jawab dulu {first}: balas *YA*, *BATAL*, atau tulis koreksinya. Setelah itu {'yang ini kutampilkan' if asked is waiting[0] and len(waiting) == 2 else 'fotonya kutampilkan satu-satu'}."
        ) + note


def _photo_name(pending, lang: str) -> str:
    en = lang == "en"
    parsed = pending.payload["parsed"]
    if pending.kind == "menu_draft":
        return "the menu photo" if en else "foto menu"
    if pending.kind != "goods_receipt":
        return "the stock book photo" if en else "foto buku stok"
    total = float(parsed.get("total_amount") or 0)
    amount = (f" (Rp {total:,.0f})" if en else f" (Rp {total:,.0f})".replace(",", ".")) if total else ""
    who = str(parsed.get("supplier") or "").strip()
    return (f"the receipt{' from ' + who if who else ''}" if en else f"nota{' ' + who if who else ''}") + amount


async def _handle_image(business: Business, message: dict, late: datetime | None = None) -> tuple[str, str | None]:
    """`late`: when the photo was sent, if that is long ago; the question says so."""
    from app.ai.reply_format.ask import when_sent

    intent, reply = await _photo_to_question(business, message, late)
    if late is None or not reply:
        return intent, reply
    lang = _lang(business)
    at = when_sent(late, getattr(business, "timezone", None) or "Asia/Jakarta", lang)
    return intent, (f"⏰ You sent this photo {at}, it only arrived now.\n\n" if lang == "en" else f"⏰ Foto ini kamu kirim {at}, baru sampai sekarang.\n\n") + reply


async def _photo_to_question(business: Business, message: dict, late: datetime | None) -> tuple[str, str | None]:
    from app.ai.vision import parse_business_document
    from app.whatsapp.client import download_media
    from app.whatsapp.storage import upload_receipt_image

    lang = _lang(business)
    en = lang == "en"
    media_id = message.get("image", {}).get("id")
    if not media_id:
        return "vision", ("Couldn't read that photo — please send it again." if en else "Fotonya nggak kebaca — coba kirim ulang ya.")

    # Immediate ack — vision parsing takes far longer than a text round-trip.
    # To whoever sent it: with extra owner numbers (wa-gw-4) that is not always the owner.
    await _send(
        message.get("from") or business.owner_phone,
        "Got your photo — reading it now…" if en else "Fotonya sudah kuterima — lagi kubaca dulu ya…",
        lang=lang,
    )

    try:
        image_bytes, mime_type = await download_media(media_id)
        image_path = await upload_receipt_image(business.id, image_bytes, mime_type)
    except Exception:
        logger.exception("photo %s could not be fetched or stored", media_id)
        return "vision_lost", (
            "*Your photo didn't come through*\n\nNothing was saved. Please send it again."
            if en else "*Fotonya belum sampai*\n\nBelum ada yang disimpan. Kirim ulang fotonya ya."
        )
    phone = normalize_phone(message["from"]) if message.get("from") else None

    # A photo captioned "menu" is the onboarding path (M5-T5): products and
    # prices become a draft catalogue, reviewed and confirmed like an invoice.
    caption = str(message.get("image", {}).get("caption") or "").lower()
    if "menu" in caption:
        return await _handle_menu_photo(business, image_bytes, mime_type, image_path, phone)

    from app.services.receipts import image_hash

    async with _ai_slots:
        parsed_doc = await parse_business_document(image_bytes, mime_type, lang="en") if en else await parse_business_document(image_bytes, mime_type)
    parsed = {**parsed_doc, "image_sha256": image_hash(image_bytes)}

    if parsed.get("document_type") == "other" or not parsed.get("items"):
        return (
            "vision",
            (
                "*Couldn't find an item list in that photo*\n\n"
                "It doesn't look like a receipt or stock book — please retake a clearer photo.\n\n"
                "_If this is a menu board, send it again with the caption *menu*._"
            )
            if en else (
                "*Daftar barang belum terbaca dari foto ini*\n\n"
                "Kayaknya bukan nota atau buku stok — coba foto ulang yang lebih jelas ya.\n\n"
                "_Kalau ini foto daftar menu, kirim ulang dengan keterangan *menu*._"
            ),
        )

    if late is not None and not parsed.get("date"):
        from app.ai.periods import business_day

        parsed["date"] = f"{business_day(late, getattr(business, 'timezone', None) or 'Asia/Jakarta', getattr(business, 'day_start_hour', 0) or 0):%Y-%m-%d}"

    # Never write stock from a photo without confirmation (roadmap M5-T4): every
    # stock-affecting photo is parked, whatever the model's confidence. The gate
    # (`needs_confirmation`) now only decides whether the prompt flags doubt.
    kind = "goods_receipt" if parsed.get("document_type") == "receipt" else None
    return "vision", await _park(business, parsed, image_path, phone, kind)


def _draft_prompt(draft: dict, lang: str = "id", *, revised: bool = False, include_confirm: bool = True) -> str:
    from app.services.invoice_draft import draft_summary

    if lang == "en":
        head = "*Updated receipt details*\n\n" if revised else "*What I read from the receipt*\n\n"
    else:
        head = "*Ini nota belanja (diperbarui)*\n\n" if revised else "*Ini nota belanja yang kubaca*\n\n"
    return head + draft_summary(draft, lang=lang, include_confirm=include_confirm)


async def _draft_prompt_with_duplicate(
    session, parsed: dict, draft: dict, lang: str = "id", *, revised: bool = False, typed: str | None = None,
    tz_name: str = "Asia/Jakarta",
) -> str:
    """`typed`: the warning when a cost typed by hand may be this nota."""
    from app.services.receipts import duplicate_warning, find_duplicate_receipt

    dup = await find_duplicate_receipt(session, parsed)
    if dup is None and typed is None:
        return _draft_prompt(draft, lang=lang, revised=revised)
    body = _draft_prompt(draft, lang=lang, revised=revised, include_confirm=False)
    if dup is None:
        return f"{body}\n\n{typed}"
    if lang != "en":
        body += f"\n\n{DUPLICATE_HELP}"
    return f"{body}\n\n{duplicate_warning(dup, lang=lang, matched_count=len(draft.get('matched') or []), tz_name=tz_name)}"


def _menu_draft_prompt(draft: dict, lang: str = "id", *, revised: bool = False) -> str:
    from app.services.menu_draft import menu_draft_summary

    if lang == "en":
        head = "*Updated menu draft*\n\n" if revised else "*What I read from the menu*\n\n"
    else:
        head = "*Draf menu (diperbarui)*\n\n" if revised else "*Ini menu yang kubaca*\n\n"
    return head + menu_draft_summary(draft, lang=lang)


async def _handle_menu_photo(
    business: Business, image_bytes: bytes, mime_type: str, image_path: str, phone: str | None = None
) -> tuple[str, str]:
    from app.ai.vision import parse_menu_photo
    from app.services.receipts import image_hash

    lang = _lang(business)
    en = lang == "en"
    async with _ai_slots:
        parsed = await parse_menu_photo(image_bytes, mime_type, lang="en") if en else await parse_menu_photo(image_bytes, mime_type)
    if not parsed.get("is_menu") or not parsed.get("products"):
        return (
            "vision_menu",
            "*Couldn't find a menu in this photo*\n\nTry taking a closer, clearer shot of the menu board."
            if en else "*Aku nggak nemu daftar produk di foto ini*\n\nCoba foto papan menunya lebih dekat dan jelas ya.",
        )
    parsed = {**parsed, "image_sha256": image_hash(image_bytes)}
    return "vision_menu", await _park(business, parsed, image_path, phone, "menu_draft")


_XLSX_MIMES = {
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
}


async def _handle_document(business: Business, message: dict, late: datetime | None = None) -> tuple[str, str | None]:
    from app.ai.composer import compose_reply
    from app.services import catalog_download
    from app.services.catalog_import import count_from_download
    from app.services.stock_import import (
        StockTemplateError,
        StockTemplateTooBig,
        apply_stock_template,
        in_order,
        parse_stock_template,
        read_alone,
    )
    from app.whatsapp.client import download_media

    lang = _lang(business)
    en = lang == "en"
    doc = message.get("document", {})
    filename = (doc.get("filename") or "").lower()
    if str(doc.get("mime_type") or "").startswith("image/"):
        # "Send as document" keeps a nota sharper than a normal photo; it is still a photo.
        return await _handle_image(business, {**message, "image": {"id": doc.get("id"), "caption": filename}}, late)
    if doc.get("mime_type") not in _XLSX_MIMES and not filename.endswith((".xlsx", ".xls")):
        return (
            "document",
            (
                "*I can't read that file type*\n\n"
                "Please send an Excel (.xlsx) file using the stock template.\n"
                "_Download it from the dashboard: Settings > Stock template._"
            )
            if en else (
                "*File ini belum bisa kubaca*\n\n"
                "Kirim file Excel (.xlsx) pakai template stok ya.\n"
                "_Templatenya bisa diunduh di dashboard: Pengaturan › Template stok._"
            ),
        )

    if late is not None:
        # An Excel is applied at once. One from yesterday would undo everything sold since.
        from app.ai.reply_format.ask import when_sent

        at = when_sent(late, getattr(business, "timezone", None) or "Asia/Jakarta", lang)
        return "document_late", (
            f"⏰ You sent this file {at}, it only arrived now. *Nothing was changed.*\n\nSend it again if the numbers are still right."
            if en else f"⏰ File ini kamu kirim {at}, baru sampai sekarang. *Belum ada yang berubah.*\n\nKirim ulang kalau angkanya masih benar ya."
        )

    try:
        data, _mime = await download_media(doc.get("id", ""))
    except Exception:
        logger.exception("file %s could not be fetched", doc.get("id"))
        return "document_lost", (
            "*Your file didn't come through*\n\nNothing was changed. Please send it again."
            if en else "*Filenya belum sampai*\n\nBelum ada yang berubah. Kirim ulang filenya ya."
        )
    try:
        rows, warnings = await read_alone(parse_stock_template, data, lang="en" if en else "id")
        download = await read_alone(catalog_download.read, data) if rows else None
    except StockTemplateTooBig as exc:
        return "document", f"*File is too big*\n\n{exc.en}" if en else f"*Filenya terlalu besar*\n\n{exc.id}"
    except StockTemplateError:
        return (
            "document",
            (
                "*Missing name and quantity columns*\n\n"
                "I opened the Excel file, but couldn't find *name* and *quantity* headers in the first row.\n"
                "_Use the stock template from Settings > Stock template._"
            )
            if en else (
                "*Kolom nama dan jumlah tidak ditemukan*\n\n"
                "Excelnya kebuka, tapi baris pertama belum punya kolom *nama* dan *jumlah*.\n"
                "_Pakai template dari Pengaturan › Template stok. Atau tambahkan judul kolom di baris pertama._"
            ),
        )

    if not rows:
        head = "*Nothing was saved yet*" if en else "*Belum ada yang disimpan*"
        return "document", head + _import_warnings(warnings, lang)
    async with tenant_session(business.id) as session:
        facts = download and await count_from_download(session, business, rows, warnings, download)
        if facts:       # the menu from the dashboard: only the stock typed in it
            return "document", _downloaded_reply(facts, in_order(warnings + facts["warnings"], lang), lang)
        facts = await apply_stock_template(session, business, rows, keep_prices=True)
    kept = facts.pop("prices_kept", [])
    warnings = facts["warnings"] = in_order(warnings + facts.get("warnings", []), lang)
    if kept or any(_WARN_ROW_RE.match(w) for w in warnings):
        # A row that was left out or looks wrong is named word for word, not at the AI's choice.
        # So is a price the file has otherwise.
        return "document", stock_import_reply(facts, warnings, lang=lang) + _prices_kept(kept, lang)
    # The import is already committed here. If the AI is down the owner must still be
    # told it worked (fin-p1-7: a 503 made "Waduh, ada gangguan" hide a saved import).
    try:
        reply = await compose_reply(business, "(owner sent a stock template)", "document", facts)
    except Exception:
        logger.exception("compose failed after the stock import was saved; sending the fixed reply")
        reply = stock_import_reply(facts, warnings, lang=lang)
    return "document", reply


_WARN_NEG_RE = re.compile(r"^row\s+(\d+):\s*negative quantity for '(.+?)' skipped$", re.I)
_WARN_EMPTY_RE = re.compile(r"^row\s+(\d+)\s+empty$", re.I)
_WARN_ROW_RE = re.compile(r"^(?:row|baris)\s+(\d+)\b", re.I)


def _localize_import_warning(raw: str, lang: str) -> str:
    s = str(raw).strip()
    if lang == "en":
        return s
    if m := _WARN_NEG_RE.match(s):
        return f"Baris {m.group(1)}: jumlah negatif untuk '{m.group(2)}' dilewati"
    if m := _WARN_EMPTY_RE.match(s):
        return f"Baris {m.group(1)} kosong"
    return _WARN_ROW_RE.sub(r"Baris \1", s)


def stock_import_reply(facts: dict, warnings: list, lang: str = "id") -> str:
    """Fixed confirmation of a committed stock import (no AI)."""
    made, updated = len(facts.get("items_created", [])), len(facts.get("items_updated", []))
    en = lang == "en"
    if en:
        u_word = "item" if updated == 1 else "items"
        m_word = "item" if made == 1 else "items"
        text = f"✅ *Stock from Excel saved*\n- {updated} {u_word} updated\n- {made} new {m_word}"
    else:
        text = f"✅ *Stok dari Excel sudah tersimpan*\n- {updated} barang diperbarui\n- {made} barang baru"
    return text + _import_warnings(warnings, lang)


def _downloaded_reply(facts: dict, warnings: list, lang: str) -> str:
    """The menu downloaded from the dashboard: what changed from old to new, and that the rest was left alone."""
    from app.services.catalog_import import _said

    en, shown = lang == "en", 10
    counted, made = facts["counted"], len(facts["items_created"])
    lines = [f"- {item.name}: {_said('current_stock', old, lang, item.unit)} {'becomes' if en else 'jadi'} {_said('current_stock', new, lang, item.unit)}"
             for item, old, new in counted[:shown]]
    if len(counted) > shown:
        lines.append(f"_+{len(counted) - shown} more_" if en else f"_+{len(counted) - shown} lainnya_")
    if made:
        lines.append(f"- {made} new item{'' if made == 1 else 's'}" if en else f"- {made} barang baru")
    if lines:
        head = "✅ *Stock from Excel saved*" if en else "✅ *Stok dari Excel sudah tersimpan*"
    else:
        head = "*No stock was changed*" if en else "*Tidak ada stok yang berubah*"
    rest = "_Stock you did not change in the file stays as it is now._" if en else "_Stok yang tidak kamu ubah di berkas tetap seperti sekarang._"
    if facts["traded"]:
        rest = ("_What was sold and received since the download is counted in._\n" if en else "_Yang terjual dan masuk sejak diunduh sudah dihitung._\n") + rest
    return "\n".join([head, *lines]) + "\n\n" + rest + _import_warnings(warnings, lang) + _prices_kept(facts["prices_kept"], lang, bool(lines))


def _prices_kept(kept: list, lang: str, stock_changed: bool = True) -> str:
    """The file is a count, and as old as the day it was made: a price that is
    otherwise now stays, and the owner hears which."""
    from app.services.catalog_import import Difference, difference_text

    if not kept:
        return ""
    en, shown = lang == "en", 10
    lines = [f"- {difference_text(Difference(item, column, now, value, item.name, unit=item.unit), lang)}" for item, column, now, value in kept[:shown]]
    if len(kept) > shown:
        lines.append(f"_+{len(kept) - shown} more_" if en else f"_+{len(kept) - shown} lainnya_")
    head, tail = (
        ("*Only the stock was changed.* The file has other prices or minimums, yours stay:",
         "_Want the ones from the file? Import the same file in the dashboard: Settings > Catalog import._")
        if en else
        ("*Yang diubah cuma stoknya.* Harga atau batas minimum di berkas beda, yang sekarang tetap dipakai:",
         "_Mau pakai yang dari berkas? Impor berkas yang sama di dashboard: Pengaturan › Impor katalog._"))
    if not stock_changed:
        head = head.split("* ", 1)[1]
    return "\n\n" + "\n".join([head, *lines]) + "\n\n" + tail


def _import_warnings(warnings: list, lang: str) -> str:
    """The rows to look at again. A name is cut, never the reason."""
    from app.services.stock_import import EXCEL_EATS

    if not warnings:
        return ""
    en, shown = lang == "en", 10
    n = len({str(w).split(": ")[0] for w in warnings if w != EXCEL_EATS[lang]})   # two doubts about one row are one row
    more = len(warnings) - shown
    head = (f"⚠️ {n} {'row needs' if n == 1 else 'rows need'} attention:" if en else f"⚠️ Ada {n} baris yang perlu dicek:")
    details = []
    for w in warnings[:shown]:
        s = _localize_import_warning(str(w), lang)
        details.append(f"- {s[:1].upper()}{s[1:]}")
    if more > 0:
        details.append(f"_+{more} more_" if en else f"_+{more} lainnya_")
    return "\n\n" + head + "\n" + "\n".join(details)
