"""Receipt/stock-book photo pipeline + the confirmation gate (Section 4).

Gate rule — a correctness requirement, not polish:
  confidence == "high" AND no listed ambiguities AND at least one item
    → commit immediately
  anything else
    → park in pending_confirmations, send the owner a summary, and only
      commit after an affirmative reply. NEVER silently write a low-confidence
      parse.
"""
import hashlib
import logging
import re
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from sqlalchemy import or_, select, true
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Item, PendingConfirmation, Receipt
from app.services.catalog import ensure_default_variant, sync_default_from_item
from app.services.stock import add_stock, open_item_stock, set_absolute_stock

logger = logging.getLogger("receipts")

PENDING_TTL_MINUTES = 60

# Fast-path confirmation keywords (id / ms / en). Anything else goes through
# the Gemini revision flow — see app/whatsapp/processor.py.
AFFIRMATIVE = {"ya", "yes", "y", "iya", "yup", "ok", "oke", "okay", "betul", "benar",
               "correct", "sip", "gas", "simpan", "save", "confirm", "ye", "boleh"}
NEGATIVE = {"no", "tidak", "tak", "ga", "gak", "nggak", "salah", "wrong", "batal",
            "cancel", "jangan", "hapus", "bukan"}


def needs_confirmation(parsed: dict) -> bool:
    return (
        parsed.get("confidence") != "high"
        or bool(parsed.get("ambiguities"))
        or not parsed.get("items")
    )


# p2-6: "yes, and add the new items too" for a stock-book photo with items not yet
# in the item list. A plain YA updates the existing items only.
AFFIRMATIVE_ALL = {"ya semua", "ya semuanya", "semua", "semuanya", "ya tambah semua", "tambah semua",
                   "ya tambahkan semua", "yes all", "all"}


# Words that may stand around a yes or a no without changing it.
_AROUND = {"deh", "dong", "aja", "saja", "kak", "min", "nih", "lah", "tolong", "please", "makasih", "terima", "kasih",
           "terimakasih", "thanks", "thank", "you", "sudah", "udah"}
_AROUND_NO = {"jadi", "usah", "disimpan", "dicatat", "simpan"}


_THANKS = re.compile(
    r"^\W*(?:makasih|makasi|mksh|terima\s*kasih|trims|thanks|thank you|thx|tq|ty)(?:\s+(?:ya+|yah|kak|min|banyak|banget|bgt|deh|a lot|so much|very much))*\W*$",
    re.I)


def is_thanks(text: str) -> bool:
    """"Makasih ya" is thanks; the "ya" in it saves no nota. "Ya, makasih" is a yes."""
    return bool(_THANKS.match(text))


def classify_reply_keyword(text: str) -> str:
    """'confirm' | 'confirm_all' | 'deny' | 'other' — pure keyword fast path."""
    word = " ".join(re.sub(r"[,.!…]", " ", text.lower()).split())
    if word in AFFIRMATIVE_ALL:
        return "confirm_all"
    if word == "👍":
        return "confirm"
    # "yaa", "iyaaa", "okee": a letter held down is the same word.
    words = [w if w in AFFIRMATIVE | NEGATIVE | _AROUND | _AROUND_NO else re.sub(r"(.)\1+", r"\1", w) for w in word.split()]
    said = set(words)
    if is_thanks(text):
        return "other"
    if said & AFFIRMATIVE and said <= AFFIRMATIVE | _AROUND:
        return "confirm"
    if words and words[0] in NEGATIVE and said <= NEGATIVE | _AROUND | _AROUND_NO and "salah" not in said - {words[0]}:
        return "deny"
    return "other"


def summarize_parse(parsed: dict, lang: str = "id") -> str:
    """The 'I read: …' body of the confirmation message (composer adds tone)."""
    en = lang == "en"
    fmt_rp = (lambda v: f"Rp {v:,.0f}") if en else (lambda v: f"Rp {v:,.0f}".replace(",", "."))
    lines = []
    for item in parsed.get("items", []):
        qty_raw = item.get("quantity", "?")
        if isinstance(qty_raw, float) and qty_raw.is_integer():
            qty = str(int(qty_raw))
        else:
            qty = str(qty_raw)
        unit = (item.get("unit") or "").strip()
        head = f"{qty} {unit} {item.get('name', '?')}".strip() if unit else f"{qty} {item.get('name', '?')}"
        price = item.get("line_total") or 0
        price_part = f" — {fmt_rp(price)}" if price else ""
        lines.append(f"- {head}{price_part}")
    total = parsed.get("total_amount") or 0
    dt = _parse_date(parsed.get("date"))
    if lines and (parsed.get("supplier") or dt or total):
        lines.append("")
    if parsed.get("supplier"):
        lines.append(f"Supplier: {parsed['supplier']}")
    if dt:
        months = _MONTHS_EN if en else _MONTHS
        lines.append(f"{'Date' if en else 'Tanggal'}: {dt.day} {months[dt.month - 1]} {dt.year}")
    if total:
        lines.append(f"*Total: {fmt_rp(total)}*")
    return "\n".join(lines) if lines else ("(no items read)" if en else "(tidak ada item terbaca)")


def _dec(value, default: str = "0") -> Decimal:
    try:
        return Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        return Decimal(default)


def _parse_date(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        return datetime.strptime(raw, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


async def find_item(session: AsyncSession, name: str) -> Item | None:
    """The item a name read off a photo refers to (loose: a contained name matches)."""
    return (
        await session.execute(select(Item).where(Item.name.ilike(f"%{name}%")).order_by(Item.name).limit(1))
    ).scalar_one_or_none()


async def new_ledger_items(session: AsyncSession, parsed: dict) -> list[str]:
    """Names on a stock-book photo that are not in the item list yet (p2-6)."""
    if parsed.get("document_type") != "stock_ledger":
        return []
    names = [(e.get("name") or "").strip() for e in parsed.get("items", [])]
    return [n for n in names if n and await find_item(session, n) is None]


async def commit_parse(
    session: AsyncSession, business: Business, parsed: dict, image_path: str, add_new_items: bool = False
) -> dict:
    """Write receipt (+ expense for purchases) and apply stock effects.

    receipt      → purchased quantities are ADDED to matching items' stock
                   (unmatched items are created so the purchase isn't lost)
    stock_ledger → quantities are ABSOLUTE (a stock count), set not added.
                   A name not in the item list is skipped unless the owner
                   asked for new items too (`add_new_items`, "YA SEMUA"; p2-6):
                   a random photo must not fill the catalogue.
    """
    doc_type = parsed.get("document_type", "receipt")
    occurred_at = _parse_date(parsed.get("date")) or datetime.now(timezone.utc)

    receipt = Receipt(
        business_id=business.id,
        image_url=image_path,
        parsed_data=parsed,
        supplier=(parsed.get("supplier") or None),
        total_amount=_dec(parsed.get("total_amount")) or None,
        occurred_at=occurred_at,
    )
    session.add(receipt)
    await session.flush()
    # Purchase history (M5-T1): link the photo to a known supplier by name.
    from app.services.suppliers import link_receipt

    await link_receipt(session, receipt)

    stock_effects: list[dict] = []
    skipped: list[str] = []
    capitalised = Decimal(0)  # stock taken in at a written price (M6-T6)
    for entry in parsed.get("items", []):
        name = (entry.get("name") or "").strip()
        if not name:
            continue
        qty = _dec(entry.get("quantity"))
        unit = (entry.get("unit") or "pcs").strip()
        unit_price = _dec(entry.get("unit_price"))

        match = await find_item(session, name)
        if match is None and doc_type == "stock_ledger" and not add_new_items:
            skipped.append(name)
            continue

        # Every branch below writes its stock_movements row in this same
        # transaction (M2-T2). A purchase price is the unit cost when written;
        # a stock count carries no cost — NULL, never a guess.
        known_cost = unit_price if unit_price > 0 else None
        if match is None:
            item = Item(
                business_id=business.id,
                name=name,
                unit=unit,
                current_stock=qty,
                cost_price=unit_price,
            )
            session.add(item)
            await session.flush()
            await open_item_stock(
                session, item,
                reason="opname" if doc_type == "stock_ledger" else "purchase",
                source_type="receipt", source_id=receipt.id, unit_cost=known_cost,
            )
            default_vname = "Regular" if getattr(business, "language_preference", "id") == "en" else "Standar"
            await ensure_default_variant(session, item, default_name=default_vname)  # M4-T1
            if doc_type != "stock_ledger" and known_cost is not None:
                capitalised += qty * known_cost
            stock_effects.append({"item": name, "action": "created", "stock": float(qty), "unit": unit})
        elif doc_type == "stock_ledger":
            old = match.current_stock
            await set_absolute_stock(
                session, match, qty, reason="opname",
                source_type="receipt", source_id=receipt.id, now=datetime.now(timezone.utc),
            )
            stock_effects.append(
                {"item": match.name, "action": "set", "old": float(old), "stock": float(qty), "unit": match.unit}
            )
        else:
            # add_stock recomputes the moving-average cost when a price was
            # written (M4-T5); the default variant mirrors it (M4-T1).
            await add_stock(
                session, match, qty, reason="purchase",
                source_type="receipt", source_id=receipt.id, unit_cost=known_cost,
                now=datetime.now(timezone.utc),
            )
            if known_cost is not None:
                await sync_default_from_item(session, match)
                capitalised += qty * known_cost
            stock_effects.append(
                {"item": match.name, "action": "added", "added": float(qty), "stock": float(match.current_stock), "unit": match.unit}
            )

    expense_amount = _dec(parsed.get("total_amount"))
    if doc_type == "receipt":
        from app.services.expenses import record_expense
        from app.services.posting import post_event

        # Books (M6-T6): what went into stock at a written price is inventory
        # (GoodsReceived, as a goods receipt posts); only the remainder of the
        # total is expensed, so a purchase is never inventory and expense both.
        is_en = getattr(business, "language_preference", "id") == "en"
        supplier_label = parsed.get("supplier") or ("purchase" if is_en else "pembelian")
        capitalised = capitalised.quantize(Decimal("0.01"))
        if capitalised > 0:
            await post_event(
                session, business.id, "GoodsReceived", {"inventory": capitalised},
                source_type="receipt", source_id=receipt.id,
                memo=f"{'receipt' if is_en else 'nota'} {supplier_label}", posted_at=occurred_at,
            )
        if expense_amount > 0:
            await record_expense(
                session, business.id, amount=expense_amount, category="bahan baku",
                description=f"{'Receipt — ' if is_en else 'Nota '}{supplier_label}", source="receipt",
                receipt_id=receipt.id, occurred_at=occurred_at,
                ledger_amount=max(expense_amount - capitalised, Decimal(0)),
            )

    await session.flush()

    facts = {
        "saved": True,
        "document_type": doc_type,
        "supplier": parsed.get("supplier"),
        "total_amount": float(expense_amount) if expense_amount else None,
        "expense_recorded": doc_type == "receipt" and expense_amount > 0,
        "stock_effects": stock_effects,
        "receipt_id": str(receipt.id),
    }
    en = getattr(business, "language_preference", "id") == "en"
    if skipped:
        facts["not_saved_not_in_item_list"] = skipped
        facts["to_add_them"] = (
            "resend the photo and reply YES ALL, or add them from the Inventory page"
            if en else "kirim ulang fotonya lalu balas YA SEMUA, atau Tambah barang di halaman Stok"
        )

    return facts


async def embed_saved(business_id: uuid.UUID, receipt_id: uuid.UUID | str) -> None:
    """The search vector of a receipt that is already saved. Run it after the commit:
    it asks Gemini, and while the save is open that would hold the stock rows a sale
    needs. Never raises: without a vector only the search by meaning misses it."""
    from app.core.db import release, tenant_session
    from app.services.rag import embed_receipt

    try:
        async with tenant_session(business_id) as session:
            receipt = await session.get(Receipt, uuid.UUID(str(receipt_id)))
            await release(session, business_id)
            await embed_receipt(session, receipt)
    except Exception:
        logger.exception("Embedding failed for receipt %s (non-fatal)", receipt_id)


# ── duplicate receipt check (fin-n1-dup-receipt) ─────────────────────────────

_MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"]
_MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def image_hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


async def find_duplicate_receipt(session: AsyncSession, parsed: dict) -> Receipt | None:
    """A saved receipt of this business that this photo likely repeats: the same
    image bytes, or the same supplier + date + total (a different photo of the
    same nota). Only receipts: a stock-book count is absolute, so a repeat is harmless."""
    if parsed.get("document_type", "receipt") != "receipt":
        return None
    digest = parsed.get("image_sha256")
    if digest:
        hit = (
            await session.execute(
                select(Receipt).where(Receipt.parsed_data["image_sha256"].astext == digest).limit(1)
            )
        ).scalar_one_or_none()
        if hit is not None:
            return hit
    supplier = " ".join(str(parsed.get("supplier") or "").lower().split())
    day = _parse_date(parsed.get("date"))
    total = _dec(parsed.get("total_amount"))
    if not (supplier and day and total > 0):
        return None
    rows = (
        await session.execute(
            select(Receipt).where(
                Receipt.occurred_at >= day,
                Receipt.occurred_at < day + timedelta(days=1),
                Receipt.total_amount == total,
            )
        )
    ).scalars().all()
    return next((r for r in rows if " ".join((r.supplier or "").lower().split()) == supplier), None)


def duplicate_warning(dup: Receipt, lang: str = "id", *, matched_count: int | None = None) -> str:
    """Appended to the read-back, so the last thing the owner reads before replying."""
    wib = dup.occurred_at.astimezone(timezone(timedelta(hours=7)))
    if lang == "en":
        who = " ".join(w.capitalize() if w.islower() else w for w in (dup.supplier or "purchase").split())
        when = f"{wib.day} {_MONTHS_EN[wib.month - 1]}"
        amount = f"Rp {dup.total_amount:,.0f}" if dup.total_amount else "no total"
        note = (
            f"\n\n_If YES, {matched_count} matched {'line' if matched_count == 1 else 'lines'} will be recorded into stock. Or type any correction._"
            if matched_count
            else ""
        )
        return (
            f"> ⚠️ *This looks like a receipt already saved: {who}, {when}, {amount}.*\n"
            "> Saving it again will double the expense and stock.\n"
            f"> Reply *YES* only if this is a new purchase, or *CANCEL*.{note}"
        )
    who = " ".join(w.capitalize() if w.islower() else w for w in (dup.supplier or "pembelian").split())
    when = f"{wib.day} {_MONTHS[wib.month - 1]}"
    amount = f"Rp {dup.total_amount:,.0f}".replace(",", ".") if dup.total_amount else "tanpa total"
    note = (
        f"\n\n_Jika YA, {matched_count} baris yang cocok dicatat ke stok. Atau tulis koreksinya._"
        if matched_count
        else ""
    )
    return (
        f"> ⚠️ *Nota ini mirip nota {who} {when} {amount} yang sudah tersimpan.*\n"
        "> Kalau dicatat lagi, pengeluaran dan stok jadi dobel.\n"
        f"> Balas *YA* kalau ini pembelian baru, atau *BATAL*.{note}"
    )


async def with_duplicate_note(session: AsyncSession, parsed: dict, prompt: str, lang: str = "id") -> str:
    dup = await find_duplicate_receipt(session, parsed)
    return prompt if dup is None else f"{prompt}\n\n{duplicate_warning(dup, lang=lang)}"


# ── photos waiting for the owner's answer ────────────────────────────────────
#
# One row per photo. They are answered one at a time, oldest first, each by the
# number that sent it: "YA" is always about the one read out last. A later photo
# waits its turn and is read out when the one before it is answered. The row is
# kept when its hour is over, so a late "YA" can be told what happened.


def _of_sender(phone: str | None):
    """`payload.phone` is missing on rows from before photos had a sender."""
    sender = PendingConfirmation.payload["phone"].astext
    return true() if phone is None else or_(sender == phone, sender.is_(None))


async def create_pending(
    session: AsyncSession, business: Business, parsed: dict, image_path: str,
    kind: str | None = None, phone: str | None = None,
) -> PendingConfirmation:
    """Joins the end of the sender's queue."""
    pending = PendingConfirmation(
        business_id=business.id,
        kind=kind or ("stock_import" if parsed.get("document_type") == "stock_ledger" else "receipt"),
        payload={"parsed": parsed, "image_path": image_path, "phone": phone},
        expires_at=datetime.now(timezone.utc) + timedelta(minutes=PENDING_TTL_MINUTES),
    )
    session.add(pending)
    await session.flush()
    return pending


async def waiting_photos(
    session: AsyncSession, business_id: uuid.UUID, phone: str | None = None, *, lock: bool = False
) -> list[PendingConfirmation]:
    """The sender's unanswered photos, oldest first. `lock`: nobody else can answer them meanwhile."""
    query = (
        select(PendingConfirmation)
        .where(PendingConfirmation.business_id == business_id, _of_sender(phone))
        .order_by(PendingConfirmation.created_at, PendingConfirmation.id)
    )
    return list((await session.execute(query.with_for_update() if lock else query)).scalars().all())


def too_late(pending: PendingConfirmation) -> bool:
    return pending.expires_at < datetime.now(timezone.utc)


def read_out(pending: PendingConfirmation, **payload) -> None:
    """This photo is the one being asked about, from now on and for an hour."""
    now = datetime.now(timezone.utc)
    pending.payload = {**pending.payload, **payload, "read_out_at": now.isoformat()}
    pending.expires_at = now + timedelta(minutes=PENDING_TTL_MINUTES)


def read_out_after(pending: PendingConfirmation, moment: datetime | None) -> bool:
    """True when the owner wrote before this photo was read out to them: that answer
    was about something else."""
    at = pending.payload.get("read_out_at")
    return bool(moment and at and datetime.fromisoformat(at) > moment)


async def discard_pending(session: AsyncSession, pending: PendingConfirmation) -> None:
    await session.delete(pending)
    await session.flush()
