"""Receipt/stock-book photo pipeline + the confirmation gate (Section 4).

Gate rule — a correctness requirement, not polish:
  confidence == "high" AND no listed ambiguities AND at least one item
    → commit immediately
  anything else
    → park in pending_confirmations, send the owner a summary, and only
      commit after an affirmative reply. NEVER silently write a low-confidence
      parse.
"""
import difflib
import hashlib
import logging
import re
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from zoneinfo import ZoneInfo

from sqlalchemy import and_, false, or_, select, true
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Item, PendingConfirmation, Receipt
from app.services.catalog import ensure_default_variant
from app.services.ledger import one_at_a_time
from app.services.stock import StockChange, add_stock, open_item_stock, write_stock

logger = logging.getLogger("receipts")

PENDING_TTL_MINUTES = 60

# Fast-path confirmation keywords (id / ms / en). Anything else goes through
# the Gemini revision flow — see app/whatsapp/processor.py.
AFFIRMATIVE = {"ya", "yes", "y", "iya", "yup", "ok", "oke", "okay", "betul", "benar", "bener", "bnr",
               "correct", "sip", "gas", "simpan", "save", "confirm", "ye", "boleh", "catat"}
NEGATIVE = {"no", "tidak", "tak", "ga", "gak", "nggak", "salah", "wrong", "batal",
            "cancel", "jangan", "hapus", "bukan", "ngga", "enggak", "engga", "gk", "tdk", "ndak"}
# These may just as well answer something else that was said since the question.
_WEAK_YES = {"ok", "oke", "okay", "sip", "gas", "boleh"}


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
# A no whatever stands next to it ("ok batal", "simpan jangan", "ga jadi ya").
_STOP = {"batal", "batalin", "batalkan", "dibatalkan", "dibatalin", "cancel", "hapus", "hapusin", "hapuskan", "dihapus", "stop", "skip", "tolak", "gajadi", "gakjadi", "gausah",
         "lewati", "lewatin", "abaikan", "ignore"}
_DONT = {"jangan", "jgn", "jngn", "jgan", "jangn", "dont"}
_NOT_WORD = r"(?:ga|gak|gk|g|ngga|nggak|enggak|engga|tidak|tdk|tak|ndak)"
_NOT_GOING = re.compile(rf"\b{_NOT_WORD} (?:jadi|usah|perlu|payah|mau|nak|disimpan|dicatat|simpan)\b|\bnever mind\b|\bdo not\b|\bbukan (?:nota|foto)\b")
# "gas jangan" is about the gas: next to a no it is a thing, not a yes.
_AROUND_STOP = _AROUND | AFFIRMATIVE - {"gas"} | {
    "jadi", "usah", "perlu", "payah", "mau", "nak", "disimpan", "dicatat", "yaudah", "yah", "eh", "ini", "itu", "tadi", "dulu", "yang", "yg",
    "nota", "notanya", "foto", "fotonya", "never", "mind", "do", "not", "it", "this", "that", "the", "then", "semua", "semuanya"}
_NO_SIGNS, _YES_SIGNS = {"👎", "❌", "🙅", "🚫"}, {"👍", "👌", "✅", "🆗"}


_THANKS = re.compile(
    r"^\W*(?:makasih|makasi|mksh|terima\s*kasih|trims|thanks|thank you|thx|tq|ty)(?:\s+(?:ya+|yah|kak|min|banyak|banget|bgt|deh|a lot|so much|very much))*\W*$",
    re.I)


def is_thanks(text: str) -> bool:
    """"Makasih ya" is thanks; the "ya" in it saves no nota. "Ya, makasih" is a yes."""
    return bool(_THANKS.match(text))


def _said(text: str) -> str:
    text = re.sub("[\U0001F3FB-\U0001F3FF\uFE0F\u200D]", "", text.lower()).replace("'", "").replace("\u2019", "")
    return " ".join(re.sub(r"[,.!\u2026]", " ", text).split())


def classify_reply_keyword(text: str) -> str:
    """'confirm' | 'confirm_all' | 'deny' | 'other' — pure keyword fast path."""
    word = _said(text)
    if word in AFFIRMATIVE_ALL:
        return "confirm_all"
    if word in _YES_SIGNS or word in _NO_SIGNS:
        return "confirm" if word in _YES_SIGNS else "deny"
    # "yaa", "iyaaa", "okee": a letter held down is the same word.
    known = AFFIRMATIVE | NEGATIVE | _AROUND_STOP | _STOP | _DONT
    words = [w if w in known else re.sub(r"(.)\1+", r"\1", w) for w in word.split()]
    said = set(words)
    if is_thanks(text) or not words:
        return "other"
    if said & AFFIRMATIVE and said <= AFFIRMATIVE | _AROUND:
        return "confirm"
    stop = said & (_STOP | _DONT) or _NOT_GOING.search(" ".join(words))
    if stop and said <= _AROUND_STOP | NEGATIVE | _STOP | _DONT and "salah" not in said:
        # "jangan batal", "ga jadi dihapus": no to the no. That is nobody's clear answer.
        turned = any(b in _STOP and (a in _DONT or a in ("jadi", "usah", "not") or re.fullmatch(_NOT_WORD, a)) for a, b in zip(words, words[1:]))
        return "other" if turned else "deny"
    if words[0] in NEGATIVE and said <= NEGATIVE | _AROUND | {"ya", "jadi", "usah"} and "salah" not in said - {words[0]}:
        return "deny"
    return "other"


def is_weak_yes(text: str) -> bool:
    """"ok", "boleh", a thumb: a yes to whatever was said last, which need not be the nota."""
    return not set(_said(text).split()) & (AFFIRMATIVE - _WEAK_YES | {"semua", "semuanya", "all"}) and not re.match(r"\W*(?:ya+|iya+|yes+)\b", text.lower())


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


async def ledger_plan(session: AsyncSession, parsed: dict, lang: str = "id") -> dict:
    """What a YA to this stock-book photo changes, line by line, with the figures of now:
    {"lines": to be set, "new": names not in the item list, "doubt": left out, with the reason}.
    The same matching as a supplier nota: "Susu" is the milk, never the Es Kopi Susu."""
    from app.ai.write_check import in_unit
    from app.services import units
    from app.services.catalog import made_to_order_item_ids
    from app.services.invoice_draft import _resolve_unit, match_item
    from app.services.pending_changes import stock_lines

    en = lang == "en"
    made = await made_to_order_item_ids(session)
    items = [i for i in (await session.execute(select(Item).order_by(Item.name))).scalars() if i.id not in made]
    found, new, doubt = [], [], []
    for entry in parsed.get("items", []):
        name = str(entry.get("name") or "").strip()
        if not name:
            continue
        unit = str(entry.get("unit") or "").strip()
        try:
            qty = Decimal(str(entry.get("quantity")))
        except (InvalidOperation, TypeError, ValueError):
            qty = Decimal(-1)
        if not qty.is_finite() or qty < 0:
            doubt.append({"name": name, "why": "the quantity is unreadable" if en else "jumlahnya tidak terbaca"})
            continue
        item, alike = await match_item(session, name, items)
        if item is None and alike:
            doubt.append({"name": name, "why": ("could be " if en else "bisa jadi ") + (" or " if en else " atau ").join(alike)})
            continue
        if item is None:
            new.append(entry)
            continue
        amount = in_unit(qty, unit.lower(), item.unit)
        if amount is None:
            uom_id, problem = await _resolve_unit(session, item, unit, lang=lang)
            if problem:
                doubt.append({"name": name, "why": problem})
                continue
            amount = await units.convert_quantity(session, qty, uom_id, item.uom_id) if uom_id else qty
        found.append((name, item, Decimal(amount)))
    twice = {i.id for _, i, _ in found if sum(i.id == j.id for _, j, _ in found) > 1}
    for name, item, _ in found:
        if item.id in twice:
            doubt.append({"name": name, "why": f"{item.name} is written twice" if en else f"{item.name} tertulis dua kali"})
    found = [f for f in found if f[1].id not in twice]
    lines = await stock_lines(session, [(item, "total", amount) for _, item, amount in found])
    return {"lines": [{**line, "name_read": name} for line, (name, _, _) in zip(lines, found)], "new": new, "doubt": doubt}


async def _new_item(session: AsyncSession, business: Business, receipt: Receipt, entry: dict, reason: str) -> tuple[Item, dict]:
    name, qty = entry["name"].strip(), _dec(entry.get("quantity"))
    unit, unit_price = (entry.get("unit") or "pcs").strip(), _dec(entry.get("unit_price"))
    item = Item(business_id=business.id, name=name, unit=unit, current_stock=qty, cost_price=unit_price)
    session.add(item)
    await session.flush()
    await open_item_stock(
        session, item, reason=reason, source_type="receipt", source_id=receipt.id, unit_cost=unit_price if unit_price > 0 else None,
    )
    default_vname = "Regular" if getattr(business, "language_preference", "id") == "en" else "Standar"
    await ensure_default_variant(session, item, default_name=default_vname)  # M4-T1
    return item, {"item": name, "action": "created", "stock": float(qty), "unit": unit}


async def commit_parse(
    session: AsyncSession, business: Business, parsed: dict, image_path: str, add_new_items: bool = False, plan: dict | None = None
) -> dict:
    """Write receipt (+ expense for purchases) and apply stock effects.

    receipt      → purchased quantities are ADDED to matching items' stock
                   (unmatched items are created so the purchase isn't lost)
    stock_ledger → quantities are ABSOLUTE (a stock count), set not added.
                   A name not in the item list is skipped unless the owner
                   asked for new items too (`add_new_items`, "YA SEMUA"; p2-6):
                   a random photo must not fill the catalogue.
                   `plan`: the lines the owner said YA to (ledger_plan); a line
                   in doubt is never written.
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
    from app.services.invoice_draft import match_item
    from app.services.suppliers import link_receipt

    await link_receipt(session, receipt)

    await one_at_a_time(session, "import", business.id)     # an Excel import at the same time makes the same new items
    stock_effects: list[dict] = []
    changes: list[tuple[StockChange, dict]] = []
    new: list[dict] = []
    skipped: list[str] = []
    doubt: list[str] = []
    capitalised = Decimal(0)  # stock taken in at a written price (M6-T6)
    # Every branch below writes its stock_movements row in this same transaction (M2-T2).
    if doc_type == "stock_ledger":
        from app.services.pending_changes import settle

        if plan is None:
            plan = await ledger_plan(session, parsed, getattr(business, "language_preference", "id"))
        for item, counted in await settle(session, plan["lines"]) or []:
            stock_effects.append({"item": item.name, "action": "set", "old": 0.0, "stock": 0.0, "unit": item.unit})
            changes.append((StockChange(item, count=counted), stock_effects[-1]))
        new = plan["new"] if add_new_items else []
        skipped = [] if add_new_items else [entry["name"].strip() for entry in plan["new"]]
        doubt = [d["name"] for d in plan["doubt"]]
    else:
        for entry in parsed.get("items", []):
            name = (entry.get("name") or "").strip()
            if not name:
                continue
            qty, unit_price = _dec(entry.get("quantity")), _dec(entry.get("unit_price"))
            # A purchase price is the unit cost when written.
            known_cost = unit_price if unit_price > 0 else None
            match, _alike = await match_item(session, name)
            if match is None:
                new.append(entry)
            else:
                stock_effects.append({"item": match.name, "action": "added", "added": float(qty), "stock": 0.0, "unit": match.unit})
                changes.append((StockChange(match, add=qty, unit_cost=known_cost), stock_effects[-1]))
            if known_cost is not None:
                capitalised += qty * known_cost

    # From here on the tills wait. First what is there already, then the new items: they reach the
    # journal, and whoever holds that may not wait for an item any more.
    reason = "opname" if doc_type == "stock_ledger" else "purchase"
    await write_stock(
        session, [change for change, _ in changes], reason=reason,
        source_type="receipt", source_id=receipt.id, now=datetime.now(timezone.utc),
    )
    for change, effect in changes:
        effect["stock"] = float(change.new)
        if "old" in effect:
            effect["old"] = float(change.old)
    made: list[Item] = []
    for entry in new:
        name, qty, unit_price = entry["name"].strip(), _dec(entry.get("quantity")), _dec(entry.get("unit_price"))
        twice, _alike = await match_item(session, name, made)
        if twice is None:
            item, effect = await _new_item(session, business, receipt, entry, reason)
            made.append(item)
            stock_effects.append(effect)
        elif doc_type == "stock_ledger":
            doubt.append(name)   # one new item with two counts: only the owner knows which is right
        else:
            await add_stock(
                session, twice, qty, reason=reason, source_type="receipt", source_id=receipt.id,
                unit_cost=unit_price if unit_price > 0 else None, now=datetime.now(timezone.utc),
            )
            stock_effects.append({"item": twice.name, "action": "added", "added": float(qty), "stock": float(twice.current_stock), "unit": twice.unit})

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
    if doubt:
        facts["left_out_in_doubt"] = doubt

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
    """The newest saved receipt that this photo likely repeats."""
    return next(iter(await _receipts_like(session, parsed)), None)


async def _receipts_like(session: AsyncSession, parsed: dict) -> list[Receipt]:
    """Every saved receipt of this business that this photo likely repeats, newest first: the same
    image bytes, or the same total with the same supplier and day (a different photo of the
    same nota). A photo is often read without its date or supplier: then a nota saved in the
    last days, or one with the same goods on it, counts as well.
    Only receipts: a stock-book count is absolute, so a repeat is harmless."""
    if parsed.get("document_type", "receipt") != "receipt":
        return []
    digest = parsed.get("image_sha256")
    day = _parse_date(parsed.get("date"))
    total = _dec(parsed.get("total_amount"))
    same_picture = Receipt.parsed_data["image_sha256"].astext == digest if digest else false()
    lately = Receipt.created_at >= datetime.now(timezone.utc) - timedelta(days=3)
    same_day = and_(Receipt.occurred_at >= day, Receipt.occurred_at < day + timedelta(days=1)) if day else lately
    rows = (
        await session.execute(
            select(Receipt)
            .where(or_(same_picture, and_(total > 0, Receipt.total_amount == total, or_(same_day, lately))))
            .order_by(Receipt.created_at.desc())
        )
    ).scalars().all()
    found = []
    for r in rows:
        saved = r.parsed_data or {}
        if digest and saved.get("image_sha256") == digest:
            found.append(r)
            continue
        if day and saved.get("date") and not day <= r.occurred_at < day + timedelta(days=1):
            continue                                    # two dates that were both read, and differ
        if _same_seller(parsed.get("supplier"), r.supplier, _goods(parsed), _goods(saved)):
            found.append(r)
    return found


def _lines(parsed: dict) -> set[tuple[str, Decimal]]:
    return {(" ".join(str(i.get("name") or "").lower().split()), _dec(i.get("quantity"))) for i in parsed.get("items") or []}


async def _nearly_like(session: AsyncSession, parsed: dict) -> list[Receipt]:
    """The same goods from the same shop, with the date read a day off or another total: the second
    phone's photo of one nota, or a new purchase. Only the owner knows. One line alone, bought again
    the next day, is what a café does every day: that needs the same date and nearly the same total."""
    lines, day = _lines(parsed), _parse_date(parsed.get("date")) or datetime.now(timezone.utc)
    if not lines or not parsed.get("supplier"):
        return []
    rows = (await session.execute(
        select(Receipt)
        .where(Receipt.supplier.is_not(None), Receipt.occurred_at >= day - timedelta(days=1), Receipt.occurred_at < day + timedelta(days=2))
        .order_by(Receipt.created_at.desc())
    )).scalars().all()
    found = []
    for r in rows:
        theirs = _lines(r.parsed_data or {})
        common, total = len(lines & theirs), _dec(parsed.get("total_amount"))
        alike = common > 1 or (r.occurred_at.date() == day.date() and abs(total - (r.total_amount or 0)) <= total / 10)
        if common * 2 > max(len(lines), len(theirs)) and alike and _same_seller(parsed["supplier"], r.supplier, set(), set()):
            found.append(r)
    return found


def _goods(parsed: dict) -> set[str]:
    return {" ".join(str(i.get("name") or "").lower().split()) for i in parsed.get("items") or []} - {""}


def _same_seller(a: str | None, b: str | None, goods_a: set[str], goods_b: set[str]) -> bool:
    a, b = (" ".join(str(x or "").lower().split()) for x in (a, b))
    if a and b:
        return a in b or b in a or difflib.SequenceMatcher(None, a, b).ratio() >= 0.8
    return bool(goods_a & goods_b) or not goods_a or not goods_b


def duplicate_warning(dup: Receipt, lang: str = "id", *, matched_count: int | None = None, tz_name: str = "Asia/Jakarta") -> str:
    """Appended to the read-back, so the last thing the owner reads before replying."""
    local = dup.occurred_at.astimezone(ZoneInfo(tz_name))
    if lang == "en":
        who = " ".join(w.capitalize() if w.islower() else w for w in (dup.supplier or "purchase").split())
        when = f"{local.day} {_MONTHS_EN[local.month - 1]}"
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
    when = f"{local.day} {_MONTHS[local.month - 1]}"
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


async def repeat_of(session: AsyncSession, parsed: dict, lang: str = "id") -> tuple[list[str], str] | None:
    """(ids, warning) when saving this nota would book a purchase twice: saved notas, or costs
    somebody typed by hand. The warning names one; the ids are all of them, so that at the YA
    one that was not there yet stands out even beside an older one."""
    from app.ai.reply_format.core import fmt_date, fmt_rp
    from app.services.pending_changes import typed_expenses_like

    if parsed.get("document_type", "receipt") != "receipt":
        return None
    saved = await _receipts_like(session, parsed)
    saved += [r for r in await _nearly_like(session, parsed) if r not in saved]
    by_hand = await typed_expenses_like(session, _dec(parsed.get("total_amount")), _parse_date(parsed.get("date")))
    ids = [str(row.id) for row in (*saved, *by_hand)]
    if not ids:
        return None
    if saved:
        return ids, duplicate_warning(saved[0], lang=lang)
    typed = by_hand[0]
    what = f" ({typed.description})" if typed.description else ""
    amount, when = fmt_rp(typed.amount, lang), fmt_date(typed.occurred_at.isoformat(), lang=lang)
    if lang == "en":
        return ids, (
            f"> ⚠️ *An expense of {amount}{what} was already typed in, dated {when}.*\n"
            "> If this is that purchase, saving the receipt records the cost twice.\n"
            "> Reply *YES* only if it is another purchase, or *CANCEL*."
        )
    return ids, (
        f"> ⚠️ *Pengeluaran {amount}{what} tanggal {when} sudah pernah diketik.*\n"
        "> Kalau itu belanja yang sama, biayanya jadi tercatat dobel.\n"
        "> Balas *YA* kalau ini belanja lain, atau *BATAL*."
    )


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
    from app.services.pending_changes import KIND

    query = (
        select(PendingConfirmation)
        .where(PendingConfirmation.business_id == business_id, PendingConfirmation.kind != KIND, _of_sender(phone))
        .order_by(PendingConfirmation.created_at, PendingConfirmation.id)
    )
    return list((await session.execute(query.with_for_update() if lock else query)).scalars().all())


def too_late(pending: PendingConfirmation) -> bool:
    from app.services.pending_changes import KIND

    if pending.kind == KIND:
        return datetime.fromisoformat(pending.payload["read_out_at"]) + timedelta(minutes=PENDING_TTL_MINUTES) < datetime.now(timezone.utc)
    return pending.expires_at < datetime.now(timezone.utc)


def read_out(pending: PendingConfirmation, **payload) -> None:
    """This photo is the one being asked about, from now on and for an hour."""
    from app.services.pending_changes import KIND

    now = datetime.now(timezone.utc)
    pending.payload = {**pending.payload, **payload, "read_out_at": now.isoformat(), "asked_at": now.isoformat(), "aside": ""}
    # The server before this one knows no typed changes and breaks on them; one whose time is over it
    # deletes, and answers "ya" normally. So going back stays possible: these are always over, and
    # `too_late` goes by read_out_at.
    pending.expires_at = now + timedelta(minutes=PENDING_TTL_MINUTES) if pending.kind != KIND else now - timedelta(days=1)


def asked_again(pending: PendingConfirmation, aside: str = "") -> None:
    """The owner was just reminded of this question. `aside`: "reminded" when that stood under
    an answer about something else, so a bare "ok" may be about that answer."""
    pending.payload = {**pending.payload, "asked_at": datetime.now(timezone.utc).isoformat(), "aside": aside}


def talked_about_something_else(pending: PendingConfirmation, since: datetime) -> None:
    """The last thing the owner read from us was not this question."""
    asked = pending.payload.get("asked_at") or pending.payload.get("read_out_at")
    if asked and datetime.fromisoformat(asked) < since:
        pending.payload = {**pending.payload, "aside": "silent"}


def read_out_after(pending: PendingConfirmation, moment: datetime | None) -> bool:
    """True when the owner wrote before this photo was read out to them: that answer
    was about something else."""
    at = pending.payload.get("read_out_at")
    return bool(moment and at and datetime.fromisoformat(at) > moment)


async def discard_pending(session: AsyncSession, pending: PendingConfirmation) -> None:
    await session.delete(pending)
    await session.flush()
