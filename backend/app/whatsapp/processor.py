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


def _take_held_photo(phone: str) -> tuple[float, dict] | None:
    held = _held_photos.pop(phone, None)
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
                head = "Which business did you mean?" if is_unclear else "Which business are you using?"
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
                head = "Belum jelas yang mana — *pilih salah satu:*"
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
        if msg_type == "text" and (held := _take_held_photo(phone)) is not None:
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

    lang = _lang(business)
    out_lang = _reply_lang(business, text) if msg_type == "text" else lang
    en = out_lang == "en"
    start = time.perf_counter()
    raw_query: str | None = None
    intent = "unsupported"
    status = "ok"
    reply: str | None = None

    try:
        if msg_type == "text":
            raw_query = message.get("text", {}).get("body", "")
            intent, reply = await _handle_text(business, raw_query, phone=normalize_phone(sender), arrived=arrived)
        elif msg_type == "image":
            intent, reply = await _handle_image(business, message)
        elif msg_type == "document":
            intent, reply = await _handle_document(business, message)
        else:
            reply = (
                "*I can't read that message type yet*\n\n"
                "You can send:\n"
                "- Text questions\n"
                "- Receipt, stock-book, or menu photos\n"
                "- Stock Excel files (.xlsx)"
                if en else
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
            await _send(sender, quota_reply(exc, lang=out_lang) + _photo_not_saved(msg_type, out_lang), lang=out_lang)
        except Exception:
            logger.exception("Failed to send quota reply")
    except AiKeyProblem as exc:
        status = "ai_key"
        try:
            await _send(sender, key_problem_reply(exc, lang=out_lang) + _photo_not_saved(msg_type, out_lang), lang=out_lang)
        except Exception:
            logger.exception("Failed to send the AI key reply")
    except Exception:
        status = "error"
        logger.exception("Error handling %s message from %s", msg_type, sender)
        try:
            err_msg = (
                "*I couldn't confirm the result*\n\n"
                "For reports, try again shortly or open the dashboard.\n"
                "Saving a change? *Check the dashboard first* to avoid recording it twice."
                if en else
                "*Hasilnya belum bisa kupastikan*\n\n"
                "Untuk laporan, coba lagi sebentar atau buka dasbor.\n"
                "Tadi mencatat sesuatu? *Cek dasbor dulu* agar tidak tercatat dua kali."
            )
            await _send(sender, err_msg, lang=out_lang)
        except Exception:
            logger.exception("Failed to send error reply")

    latency_ms = int((time.perf_counter() - start) * 1000)
    try:
        async with tenant_session(business.id) as session:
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


def _photo_not_saved(msg_type: str, lang: str) -> str:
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


def quota_reply(exc: QuotaExhausted, lang: str = "id") -> str:
    """The owner-facing text when the free AI quota is used up."""
    if exc.daily and exc.resets_at is not None:
        wib = exc.resets_at.astimezone(timezone(timedelta(hours=7)))
        if lang == "en":
            at = f"{wib:%H:%M} WIB ({wib + timedelta(hours=1):%H:%M} WITA)"
            return (
                "⚠️ *Today's free AI usage limit reached*\n\n"
                f"Resets around *{at}* — your data is safe.\n"
                "_In the meantime, POS and the dashboard keep working normally._"
            )
        at = f"{wib:%H.%M} WIB ({wib + timedelta(hours=1):%H.%M} WITA)"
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


async def _handle_text(
    business: Business, text: str, phone: str | None = None, arrived: datetime | None = None
) -> tuple[str, str]:
    """`phone`: the sender, whose last turns with this cafe resolve follow-ups (p2-9)
    and whose photos a YA is about. `arrived`: when the message came in.

    No model is ever asked while a transaction is open: what the owner confirmed is
    saved first, and a slow or dead AI holds nothing a sale needs."""
    from app.ai.router import handle_text as route_text
    from app.ai.vision import revise_parse
    from app.services.receipts import classify_reply_keyword, is_thanks, read_out_after, too_late, waiting_photos

    lang = _lang(business)
    verdict = classify_reply_keyword(text)
    if verdict != "other":
        return await _answer_photo(business, text, verdict, phone, arrived)

    async with tenant_session(business.id) as session:
        waiting = await waiting_photos(session, business.id, phone)
        asked = waiting[0] if waiting and not too_late(waiting[0]) and not read_out_after(waiting[0], arrived) else None

    if is_thanks(text):
        en = _reply_lang(business, text) == "en"
        if asked is not None:
            name = _photo_name(asked, "en" if en else "id")
            return "thanks", (
                f"You're welcome! {name[0].upper()}{name[1:]} is not saved yet: reply *YES* to save it, or *NO*."
                if en else f"Sama-sama! {name[0].upper()}{name[1:]} belum disimpan: balas *YA* untuk menyimpan, atau *BATAL*."
            )
        return "thanks", "You're welcome! Ask me anything, anytime." if en else "Sama-sama! Kabari aja kalau mau cek yang lain."

    async with _ai_slots:
        if asked is not None:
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
        async with tenant_session(business.id) as session:
            routed = await route_text(session, business, text, history=memory.recent(key) if key else None)
    if key and routed.tool:
        memory.remember(key, text, routed.tool, routed.args, routed.reply)
    return routed.intent, routed.reply


async def _answer_photo(
    business: Business, text: str, verdict: str, phone: str | None, arrived: datetime | None
) -> tuple[str, str]:
    """YA / YA SEMUA / BATAL for the photo read out last, then the next one waiting."""
    from app.ai.composer import compose_reply
    from app.services.receipts import (
        commit_parse,
        discard_pending,
        embed_saved,
        read_out_after,
        too_late,
        waiting_photos,
    )

    lang = _lang(business)
    en = lang == "en"
    async with tenant_session(business.id) as session:
        waiting = await waiting_photos(session, business.id, phone, lock=True)
        if not waiting and re.match(r"\W*(?:ok|oke|okay|sip|gas)\b", text, re.I):
            return "nothing_waiting", "Okay. Ask me anything, anytime." if en else "Oke. Kabari aja kalau mau cek yang lain."
        if not waiting:
            return "nothing_waiting", (
                "Okay. No photo is waiting for your answer right now."
                if en else "Oke. Lagi nggak ada foto yang menunggu jawabanmu."
            )
        pending, rest = waiting[0], waiting[1:]
        payload = pending.payload

        if verdict != "deny" and read_out_after(pending, arrived):
            return "vision_unseen", (
                "Your reply came in before I finished reading this photo. Check what I read above, then reply *YES* again."
                if en else "Balasanmu masuk sebelum foto ini selesai kubaca. Cek dulu yang kubaca di atas, lalu balas *YA* sekali lagi."
            )
        if verdict != "deny" and too_late(pending):
            prompt = await _read_out(session, business, pending, lang=lang)
            return "vision_late", (
                "⏰ This photo waited over an hour, so *it has not been saved yet*. Check it once more:\n\n"
                if en else "⏰ Foto ini sudah lewat satu jam, jadi *belum disimpan*. Cek sekali lagi ya:\n\n"
            ) + prompt

        if verdict == "deny":
            await discard_pending(session, pending)
            intent, facts = "vision_deny", None
        elif pending.kind == "menu_draft":
            # Menu photo (M5-T5): new products become items with variants.
            from app.services.menu_draft import confirm_menu_draft

            intent, facts = "vision_menu_confirm", await confirm_menu_draft(session, business, payload["draft"])
            await discard_pending(session, pending)
        else:
            intent = "vision_confirm"
            if pending.kind == "goods_receipt":
                # Supplier invoice (M5-T4): the matched lines become a goods
                # receipt; questions were skipped and are named in the reply.
                from app.services.invoice_draft import confirm_draft

                facts = await confirm_draft(session, business, payload["draft"], payload["image_path"], payload["parsed"])
            else:
                facts = await commit_parse(
                    session, business, payload["parsed"], payload["image_path"], add_new_items=verdict == "confirm_all",
                )
            await discard_pending(session, pending)
    # Saved. Nothing below can undo it, so nothing below may sound as if it did.

    if facts is None:
        reply = (
            "Cancelled — nothing was saved. Send the photo again whenever you'd like to retry."
            if en else "Oke, dibatalkan — nggak ada yang disimpan. Kirim ulang fotonya kalau mau coba lagi."
        )
    else:
        reply = await compose_reply(business, text, intent, facts)
        if facts.get("receipt_id"):
            _later(embed_saved(business.id, facts["receipt_id"]))
    if rest:
        async with tenant_session(business.id) as session:
            waiting = await waiting_photos(session, business.id, phone, lock=True)
            if waiting:
                left = len(waiting)
                head = (
                    f"📷 *{left} more photo{'s' if left > 1 else ''} waiting.* This one is next:"
                    if en else f"📷 *Masih ada {left} foto lagi.* Berikutnya:"
                )
                reply = f"{reply}\n\n{head}\n\n{await _read_out(session, business, waiting[0], lang=lang)}"
    return intent, reply


_running: set[asyncio.Task] = set()


def _later(coro) -> None:
    """Runs after the reply is out; the owner does not wait for it."""
    task = asyncio.create_task(coro)
    _running.add(task)
    task.add_done_callback(_running.discard)


async def _read_out(session, business: Business, pending, lang: str = "id", *, revised: bool = False) -> str:
    """What this photo says, matched against today's item list, and the question that goes with it."""
    from app.services.receipts import needs_confirmation, new_ledger_items, read_out

    parsed = pending.payload["parsed"]
    if pending.kind == "menu_draft":
        from app.services.menu_draft import build_menu_draft

        draft = await build_menu_draft(session, business, parsed)
        read_out(pending, draft=draft)
        return _menu_draft_prompt(draft, lang=lang, revised=revised)
    if pending.kind == "goods_receipt":
        from app.services.invoice_draft import build_draft

        draft = await build_draft(session, business, parsed)
        read_out(pending, draft=draft)
        return await _draft_prompt_with_duplicate(session, parsed, draft, lang=lang, revised=revised)
    read_out(pending)
    prompt = _confirmation_prompt(parsed, await new_ledger_items(session, parsed), lang=lang)
    if needs_confirmation(parsed) and not revised:
        warn = "⚠️ Some parts were hard to read — please double-check.\n\n" if lang == "en" else "⚠️ Ada bagian yang kurang jelas, tolong dicek.\n\n"
        prompt = warn + prompt
    return prompt


async def _park(business: Business, parsed: dict, image_path: str, phone: str | None, kind: str | None) -> str:
    """A photo that was read joins the sender's queue. Read out at once when nothing is
    before it; otherwise the owner hears that it is safe and what to answer first."""
    from app.services.receipts import create_pending, discard_pending, too_late, waiting_photos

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
        first = _photo_name(waiting[0], lang)
        mine = _photo_name(again, lang)
        return (
            f"📷 {mine} is read and *waiting its turn*. Nothing is saved yet.\n\n"
            f"First answer {first}: reply *YES*, *CANCEL*, or type a correction. Then I'll show this one."
            if en else
            f"📷 {mine} sudah kubaca dan *menunggu giliran*. Belum ada yang disimpan.\n\n"
            f"Jawab dulu {first}: balas *YA*, *BATAL*, atau tulis koreksinya. Setelah itu yang ini kutampilkan."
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


async def _handle_image(business: Business, message: dict) -> tuple[str, str | None]:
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
    session, parsed: dict, draft: dict, lang: str = "id", *, revised: bool = False
) -> str:
    from app.services.receipts import duplicate_warning, find_duplicate_receipt

    dup = await find_duplicate_receipt(session, parsed)
    if dup is None:
        return _draft_prompt(draft, lang=lang, revised=revised)
    body = _draft_prompt(draft, lang=lang, revised=revised, include_confirm=False)
    if lang != "en":
        body += f"\n\n{DUPLICATE_HELP}"
    return f"{body}\n\n{duplicate_warning(dup, lang=lang, matched_count=len(draft.get('matched') or []))}"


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


async def _handle_document(business: Business, message: dict) -> tuple[str, str | None]:
    from app.ai.composer import compose_reply
    from app.services.stock_import import (
        StockTemplateError,
        apply_stock_template,
        parse_stock_template,
    )
    from app.whatsapp.client import download_media

    lang = _lang(business)
    en = lang == "en"
    doc = message.get("document", {})
    filename = (doc.get("filename") or "").lower()
    if str(doc.get("mime_type") or "").startswith("image/"):
        # "Send as document" keeps a nota sharper than a normal photo; it is still a photo.
        return await _handle_image(business, {**message, "image": {"id": doc.get("id"), "caption": filename}})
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

    try:
        data, _mime = await download_media(doc.get("id", ""))
    except Exception:
        logger.exception("file %s could not be fetched", doc.get("id"))
        return "document_lost", (
            "*Your file didn't come through*\n\nNothing was changed. Please send it again."
            if en else "*Filenya belum sampai*\n\nBelum ada yang berubah. Kirim ulang filenya ya."
        )
    try:
        rows, warnings = parse_stock_template(data)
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

    async with tenant_session(business.id) as session:
        facts = await apply_stock_template(session, business, rows)
    facts["warnings"] = warnings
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
_WARN_ROW_RE = re.compile(r"^row\s+(\d+)\b", re.I)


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
    if warnings:
        n = len(warnings)
        head = (f"⚠️ {n} {'row needs' if n == 1 else 'rows need'} attention:" if en else f"⚠️ Ada {n} baris yang perlu dicek:")
        details = []
        for w in warnings[:2]:
            s = _localize_import_warning(str(w), lang)
            if len(s) > 70:
                s = s[:69].rstrip() + "…"
            details.append(f"- {s}")
        if n > 2:
            details.append(f"_+{n - 2} more_" if en else f"_+{n - 2} lainnya_")
        text += "\n\n" + head + "\n" + "\n".join(details)
    return text
