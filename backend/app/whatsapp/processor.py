"""Inbound message processing — runs in the background after the webhook 200.

Pipeline per message:
  resolve business (sender phone vs businesses.owner_phone / extra_owner_numbers;
  a number on several cafes picks one, remembered: wa-gw-5)
  → branch on message.type (text / image / document)
  → reply via the Cloud API
  → persist a request_logs row (raw query, classified intent, latency, status)
"""
import logging
import re
import time
from datetime import timedelta, timezone

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from app.ai.gemini import QuotaExhausted
from app.core.db import plain_session, tenant_session
from app.models import Business, ProcessedMessage, RequestLog
from app.whatsapp.answer_copy import DUPLICATE_HELP, QUOTA_HELP
from app.whatsapp.client import normalize_phone, send_text

logger = logging.getLogger("processor")

# fin-n2-photo-before-pick: a photo from a number on several cafes arrives before
# a cafe is picked. One per number is kept (the latest) and read right after the
# pick; it expires after 15 minutes. In memory: a restart inside those minutes
# loses it, and the owner just resends.
_PHOTO_WAIT_SECONDS = 15 * 60
_held_photos: dict[str, tuple[float, dict]] = {}

# Owners who wrote since the start, with their café's language: the only numbers that may
# get the apology when the lookup itself fails. A number we do not know gets nothing.
_owners_seen: dict[str, str] = {}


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


async def _process_message(message: dict, held_since: float | None = None) -> None:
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
            _held_photos[phone] = (held_since if held_since is not None else time.monotonic(), message)
            if held_since is not None:
                return  # still no cafe after a reply: the list was just sent, keep waiting quietly
        await _send(sender, pick_text, lang=pick_lang)
        logger.info("Asked %s which cafe to use (type=%s)", sender, msg_type)
        if msg_type == "text" and (held := _take_held_photo(phone)) is not None:
            # A real pick reads the photo now; an unclear reply parks it again, same clock.
            await _process_message(held[1], held_since=held[0])
        return

    if business is None:
        # Unknown number: no reply at all (owner's decision 2026-11-22). The bot
        # serves the owner only; customers ask the café's own staffed number,
        # and a bot that never writes to strangers keeps the number's ban risk
        # low. No DB log (request_logs RLS requires a business_id).
        logger.info("Ignored message from unregistered number %s (type=%s)", sender, msg_type)
        return

    out_lang = _owners_seen[sender] = _lang(business)
    start = time.perf_counter()
    raw_query: str | None = None
    intent = "unsupported"
    status = "ok"
    reply: str | None = None

    try:
        if msg_type == "text":
            out_lang = _reply_lang(business, text)
            raw_query = message.get("text", {}).get("body", "")
            intent, reply = await _handle_text(business, raw_query, phone=normalize_phone(sender))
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
            await _send(sender, quota_reply(exc, lang=out_lang), lang=out_lang)
        except Exception:
            logger.exception("Failed to send quota reply")
    except Exception:
        status = "error"
        logger.exception("Error handling %s message from %s", msg_type, sender)
        await _apologise(sender, out_lang)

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


async def _handle_text(business: Business, text: str, phone: str | None = None) -> tuple[str, str]:
    """`phone`: the sender, whose last turns with this cafe resolve follow-ups (p2-9)."""
    from app.ai.composer import compose_reply
    from app.ai.router import handle_text as route_text
    from app.ai.vision import revise_parse
    from app.services.receipts import (
        classify_reply_keyword,
        commit_parse,
        create_pending,
        discard_pending,
        get_active_pending,
        new_ledger_items,
    )

    async with tenant_session(business.id) as session:
        pending = await get_active_pending(session, business.id)

        if pending is not None:
            verdict = classify_reply_keyword(text)
            payload = pending.payload

            if verdict in ("confirm", "confirm_all"):
                if pending.kind == "goods_receipt":
                    # Supplier invoice (M5-T4): the matched lines become a goods
                    # receipt; questions were skipped and are named in the reply.
                    from app.services.invoice_draft import confirm_draft

                    facts = await confirm_draft(
                        session, business, payload["draft"], payload["image_path"], payload["parsed"]
                    )
                elif pending.kind == "menu_draft":
                    # Menu photo (M5-T5): new products become items with variants.
                    from app.services.menu_draft import confirm_menu_draft

                    facts = await confirm_menu_draft(session, business, payload["draft"])
                    await discard_pending(session, pending)
                    reply = await compose_reply(business, text, "vision_menu_confirm", facts)
                    return "vision_menu_confirm", reply
                else:
                    facts = await commit_parse(
                        session, business, payload["parsed"], payload["image_path"],
                        add_new_items=verdict == "confirm_all",
                    )
                await discard_pending(session, pending)
                # Saved before the AI writes the answer: until then every till waits
                # for this stock and the journal, and Gemini takes seconds.
                await session.commit()
                try:
                    reply = await compose_reply(business, text, "vision_confirm", facts)
                except Exception:
                    logger.exception("compose failed after the photo was saved; sending the fixed reply")
                    reply = photo_saved_reply(facts, lang=_lang(business))
                return "vision_confirm", reply

            lang = _lang(business)
            if verdict == "deny":
                await discard_pending(session, pending)
                return (
                    "vision_deny",
                    "Cancelled — nothing was saved. Send the photo again whenever you'd like to retry."
                    if lang == "en" else
                    "Oke, dibatalkan — nggak ada yang disimpan. Kirim ulang fotonya kalau mau coba lagi.",
                )

            # Anything else: maybe a correction, maybe an unrelated question.
            revision = await revise_parse(payload["parsed"], text, lang="en") if lang == "en" else await revise_parse(payload["parsed"], text)
            if not revision["unrelated"]:
                if payload["parsed"].get("image_sha256"):
                    revision["parsed"] = {**revision["parsed"], "image_sha256": payload["parsed"]["image_sha256"]}
                if pending.kind == "menu_draft":
                    from app.services.menu_draft import build_menu_draft

                    draft = await build_menu_draft(session, business, revision["parsed"])
                    await create_pending(
                        session, business, revision["parsed"], payload["image_path"],
                        kind="menu_draft", extra={"draft": draft},
                    )
                    return "vision_revise", _menu_draft_prompt(draft, lang=lang, revised=True)
                if pending.kind == "goods_receipt":
                    from app.services.invoice_draft import build_draft

                    draft = await build_draft(session, business, revision["parsed"])
                    await create_pending(
                        session, business, revision["parsed"], payload["image_path"],
                        kind="goods_receipt", extra={"draft": draft},
                    )
                    return "vision_revise", await _draft_prompt_with_duplicate(
                        session, revision["parsed"], draft, lang=lang, revised=True, tz_name=business.timezone
                    )
                await create_pending(session, business, revision["parsed"], payload["image_path"])
                return "vision_revise", _confirmation_prompt(
                    revision["parsed"], await new_ledger_items(session, revision["parsed"]), lang=lang
                )
            # Unrelated → keep the pending and answer normally below.

        from app.ai import memory

        key = memory.chat_key(phone, business.id) if phone else None
        routed = await route_text(session, business, text, history=memory.recent(key) if key else None)
        if key and routed.tool:
            memory.remember(key, text, routed.tool, routed.args, routed.reply)
        return routed.intent, routed.reply


async def _handle_image(business: Business, message: dict) -> tuple[str, str | None]:
    from app.ai.composer import compose_reply
    from app.ai.vision import parse_business_document
    from app.services.receipts import commit_parse, create_pending, needs_confirmation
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

    image_bytes, mime_type = await download_media(media_id)
    image_path = await upload_receipt_image(business.id, image_bytes, mime_type)

    # A photo captioned "menu" is the onboarding path (M5-T5): products and
    # prices become a draft catalogue, reviewed and confirmed like an invoice.
    caption = str(message.get("image", {}).get("caption") or "").lower()
    if "menu" in caption:
        return await _handle_menu_photo(business, image_bytes, mime_type, image_path)

    from app.services.receipts import image_hash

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
    async with tenant_session(business.id) as session:
        if parsed.get("document_type") == "receipt":
            from app.services.invoice_draft import build_draft

            draft = await build_draft(session, business, parsed)
            await create_pending(session, business, parsed, image_path, kind="goods_receipt", extra={"draft": draft})
            return "vision", await _draft_prompt_with_duplicate(session, parsed, draft, lang=lang, tz_name=business.timezone)

        from app.services.receipts import new_ledger_items

        await create_pending(session, business, parsed, image_path)
        prompt = _confirmation_prompt(parsed, await new_ledger_items(session, parsed), lang=lang)
        if needs_confirmation(parsed):
            warn = "⚠️ Some parts were hard to read — please double-check.\n\n" if en else "⚠️ Ada bagian yang kurang jelas, tolong dicek.\n\n"
            prompt = warn + prompt
        return "vision", prompt


def _draft_prompt(draft: dict, lang: str = "id", *, revised: bool = False, include_confirm: bool = True) -> str:
    from app.services.invoice_draft import draft_summary

    if lang == "en":
        head = "*Updated receipt details*\n\n" if revised else "*What I read from the receipt*\n\n"
    else:
        head = "*Ini nota belanja (diperbarui)*\n\n" if revised else "*Ini nota belanja yang kubaca*\n\n"
    return head + draft_summary(draft, lang=lang, include_confirm=include_confirm)


async def _draft_prompt_with_duplicate(
    session, parsed: dict, draft: dict, lang: str = "id", *, revised: bool = False, tz_name: str = "Asia/Jakarta"
) -> str:
    from app.services.receipts import duplicate_warning, find_duplicate_receipt

    dup = await find_duplicate_receipt(session, parsed)
    if dup is None:
        return _draft_prompt(draft, lang=lang, revised=revised)
    body = _draft_prompt(draft, lang=lang, revised=revised, include_confirm=False)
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


async def _handle_menu_photo(business: Business, image_bytes: bytes, mime_type: str, image_path: str) -> tuple[str, str]:
    from app.ai.vision import parse_menu_photo
    from app.services.menu_draft import build_menu_draft
    from app.services.receipts import create_pending

    lang = _lang(business)
    en = lang == "en"
    parsed = await parse_menu_photo(image_bytes, mime_type, lang="en") if en else await parse_menu_photo(image_bytes, mime_type)
    if not parsed.get("is_menu") or not parsed.get("products"):
        return (
            "vision_menu",
            "*Couldn't find a menu in this photo*\n\nTry taking a closer, clearer shot of the menu board."
            if en else "*Aku nggak nemu daftar produk di foto ini*\n\nCoba foto papan menunya lebih dekat dan jelas ya.",
        )
    async with tenant_session(business.id) as session:
        draft = await build_menu_draft(session, business, parsed)
        await create_pending(session, business, parsed, image_path, kind="menu_draft", extra={"draft": draft})
        return "vision_menu", _menu_draft_prompt(draft, lang=lang)


_XLSX_MIMES = {
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
}


async def _handle_document(business: Business, message: dict) -> tuple[str, str | None]:
    from app.ai.composer import compose_reply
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

    data, _mime = await download_media(doc.get("id", ""))
    try:
        rows, warnings = await read_alone(parse_stock_template, data, lang="en" if en else "id")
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
        facts = await apply_stock_template(session, business, rows)
    warnings = facts["warnings"] = in_order(warnings + facts.get("warnings", []), lang)
    if any(_WARN_ROW_RE.match(w) for w in warnings):
        # A row that was left out or looks wrong is named word for word, not at the AI's choice.
        return "document", stock_import_reply(facts, warnings, lang=lang)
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


def photo_saved_reply(facts: dict, lang: str = "id") -> str:
    """Fixed confirmation of a photo that is already in the books (no AI)."""
    from app.ai.reply_format import fmt_rp

    en = lang == "en"
    n = len(facts.get("stock_effects", []))
    text = f"✅ *Photo saved*\n- {n} stock {'item' if n == 1 else 'items'} updated" if en else f"✅ *Fotonya sudah tersimpan*\n- {n} barang di stok diperbarui"
    if facts.get("expense_recorded"):
        amount = fmt_rp(facts["total_amount"], lang)
        text += f"\n- Expense recorded: {amount}" if en else f"\n- Pengeluaran tercatat: {amount}"
    if left := facts.get("skipped") or facts.get("not_saved_not_in_item_list"):
        text += f"\n\n⚠️ {'Not in stock yet' if en else 'Belum masuk stok'}: {', '.join(left)}"
    return text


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
