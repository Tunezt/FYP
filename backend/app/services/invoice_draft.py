"""Supplier invoice photo → draft goods receipt (roadmap M5-T4).

Sits on the existing vision path: the photo is parsed (app/ai/vision.py), then
this module turns the parse into a DRAFT — supplier matched by name, every line
matched to an existing item — that is parked in `pending_confirmations` and
described to the owner. Nothing touches stock until the owner replies YA; then
the matched lines become one goods receipt (M5-T3: stock in, `purchase` ledger
rows, moving-average cost, supplier history).

Rules that are the whole point:
  * Never write stock from a photo without confirmation — a draft is always
    parked, whatever the model's confidence.
  * Unmatched lines are surfaced as QUESTIONS, never guesses: they are listed
    with any near-miss candidates and are skipped on confirmation. A correction
    reply goes through the revision flow and the draft is rebuilt.
  * A unit the photo names that cannot be converted into the item's unit is also
    a question, not a silent "close enough".

The dashboard (till-1) uses the same parse, the same draft and the same
confirmation: the owner checks the lines on screen instead of replying YA, and
may answer a question by picking the item (`item_id` on a line).
"""
from __future__ import annotations

import difflib
import uuid
from decimal import Decimal, InvalidOperation

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Item
from app.services import units
from app.services.catalog import made_to_order_item_ids
from app.services.suppliers import supplier_by_name

MATCH_THRESHOLD = 0.72
AMBIGUITY_GAP = 0.08


def _dec(value) -> Decimal:
    try:
        return Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        return Decimal(0)


def _norm(s) -> str:
    return " ".join(str(s or "").lower().replace(".", " ").split())


def _score(read: str, name: str) -> float:
    r, n = _norm(read), _norm(name)
    if not r or not n:
        return 0.0
    if r == n:
        return 1.0
    if r in n or n in r:
        return 0.9
    ratio = difflib.SequenceMatcher(None, r, n).ratio()
    # "gula pasir" is no typo of "Gula Aren": a word of its own on both sides is another product.
    if _own_words(r, n) and _own_words(n, r):
        return min(ratio, MATCH_THRESHOLD - 0.01)
    return ratio


def _own_words(a: str, b: str) -> list[str]:
    """The words of `a` that nothing in `b` looks like."""
    return [w for w in a.split() if all(difflib.SequenceMatcher(None, w, v).ratio() < 0.6 for v in b.split())]


def _shares_a_word(a: str, b: str) -> bool:
    """Letters in common are not enough to say "mirip": "kantong kresek" has half of those of "Pisang Goreng Keju"."""
    return any(len(w) > 2 and difflib.SequenceMatcher(None, w, v).ratio() >= 0.7 for w in a.split() for v in b.split())


async def match_item(session: AsyncSession, read_name: str, items: list[Item] | None = None) -> tuple[Item | None, list[str]]:
    """Best matching item, or None plus the names of near misses (candidates)."""
    if items is None:
        items = (await session.execute(select(Item).order_by(Item.name))).scalars().all()
    scored = sorted(((_score(read_name, i.name), i) for i in items), key=lambda t: t[0], reverse=True)
    if not scored or scored[0][0] < MATCH_THRESHOLD:
        return None, [i.name for s, i in scored[:3] if s >= 0.5 and _shares_a_word(_norm(read_name), _norm(i.name))]
    best_score, best = scored[0]
    if best_score < 1.0 and len(scored) > 1 and scored[1][0] >= MATCH_THRESHOLD and best_score - scored[1][0] < AMBIGUITY_GAP:
        return None, [i.name for s, i in scored[:3] if s >= MATCH_THRESHOLD]  # ambiguous: ask
    return best, []


async def _resolve_unit(session: AsyncSession, item: Item, unit_text: str, *, lang: str = "id") -> tuple[uuid.UUID | None, str | None]:
    """(uom_id to receive in, problem). uom_id None = the item's own unit."""
    text = (unit_text or "").strip()
    if not text or _norm(text) == _norm(item.unit):
        return None, None
    en = lang == "en"
    uom = await units.uom_by_code(session, text)
    if uom is None:
        return None, (
            f"unit '{text}' is unknown for {item.name} (stocked in {item.unit})"
            if en else f"satuan '{text}' tidak dikenal untuk {item.name} (stok dalam {item.unit})"
        )
    if item.uom_id is None or uom.id == item.uom_id:
        if item.uom_id is None and _norm(text) != _norm(item.unit):
            return None, (
                f"unit '{text}' differs from {item.name}'s stock unit ({item.unit}) and the item has no formal unit yet"
                if en else f"satuan '{text}' beda dengan satuan stok {item.name} ({item.unit}) dan barangnya belum punya satuan resmi"
            )
        return None, None
    try:
        await units.convert_quantity(session, Decimal(1), uom.id, item.uom_id)
    except units.UnitConversionMissing:
        return None, (
            f"no conversion from {uom.code} → {item.unit} for {item.name}"
            if en else f"tidak ada konversi {uom.code} → {item.unit} untuk {item.name}"
        )
    return uom.id, None


async def build_draft(session: AsyncSession, business: Business, parsed: dict) -> dict:
    """Match a parsed invoice to the catalogue. Pure read; writes nothing."""
    lang = "en" if getattr(business, "language_preference", "id") == "en" else "id"
    en = lang == "en"
    supplier_text = (parsed.get("supplier") or "").strip()
    supplier = await supplier_by_name(session, supplier_text, active_only=True) if supplier_text else None
    items = (await session.execute(select(Item).order_by(Item.name))).scalars().all()
    # Nobody sells us an Es Kopi Susu: a line reading "susu" is about the milk.
    made = await made_to_order_item_ids(session)
    bought = [i for i in items if i.id not in made]

    matched: list[dict] = []
    questions: list[dict] = []
    for entry in parsed.get("items", []) or []:
        read_name = str(entry.get("name") or "").strip()
        quantity = _dec(entry.get("quantity"))
        unit_text = str(entry.get("unit") or "").strip()
        unit_price = _dec(entry.get("unit_price"))
        line_total = _dec(entry.get("line_total"))
        if unit_price <= 0 and line_total > 0 and quantity > 0:
            unit_price = (line_total / quantity).quantize(Decimal("0.01"))
        base = {"name_read": read_name, "quantity": str(quantity), "unit_read": unit_text,
                "unit_price": str(unit_price), "line_total": str(line_total)}
        if not read_name or quantity <= 0:
            questions.append({**base, "reason": "name or quantity unreadable" if en else "nama atau jumlah tidak terbaca", "candidates": []})
            continue
        chosen = entry.get("item_id")
        if chosen:
            # The owner picked the item on the dashboard (till-1): their answer
            # to the question, so no fuzzy match is needed. It still has to be
            # one of this business's items.
            item = next((i for i in items if str(i.id) == str(chosen)), None)
            candidates = []
            if item is None:
                questions.append({**base, "reason": "selected item not found" if en else "barang yang dipilih tidak ditemukan", "candidates": []})
                continue
        else:
            item, candidates = await match_item(session, read_name, bought)
        if item is None:
            if en:
                reason = "similar to: " + ", ".join(candidates) if candidates else "not in your item list yet"
            else:
                reason = "mirip dengan: " + ", ".join(candidates) if candidates else "belum ada di daftar barang"
            questions.append({**base, "reason": reason, "candidates": candidates})
            continue
        uom_id, problem = await _resolve_unit(session, item, unit_text, lang=lang)
        if problem:
            questions.append({**base, "reason": problem, "candidates": [item.name], "item_id": str(item.id)})
            continue
        matched.append({**base, "item_id": str(item.id), "item_name": item.name, "item_unit": item.unit,
                        "uom_id": str(uom_id) if uom_id else None})

    return {
        "kind": "goods_receipt_draft",
        "supplier_text": supplier_text,
        "supplier_id": str(supplier.id) if supplier else None,
        "supplier_name": supplier.name if supplier else None,
        "date": parsed.get("date") or "",
        "total_amount": str(_dec(parsed.get("total_amount"))),
        "matched": matched,
        "questions": questions,
        "confidence": parsed.get("confidence"),
        "ambiguities": list(parsed.get("ambiguities") or []),
    }


def _rp(value, lang: str = "id") -> str:
    formatted = f"Rp {Decimal(str(value)):,.0f}"
    return formatted if lang == "en" else formatted.replace(",", ".")


_MONTHS_ID = ("Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des")
_MONTHS_EN = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _fmt_date(raw: str | None, lang: str = "id") -> str:
    if not raw:
        return ""
    s = str(raw).strip()[:10]
    parts = s.split("-")
    if len(parts) == 3 and all(p.isdigit() for p in parts):
        y, mo, d = int(parts[0]), int(parts[1]), int(parts[2])
        if 1 <= mo <= 12:
            months = _MONTHS_EN if lang == "en" else _MONTHS_ID
            return f"{d} {months[mo - 1]} {y}"
    return s


def draft_summary(draft: dict, lang: str = "id", *, include_confirm: bool = True) -> str:
    """What the owner sees before replying YA / YES. Every question is explicit."""
    en = lang == "en"
    matched = draft["matched"]
    questions = draft["questions"]
    sections: list[str] = []

    if matched:
        m_lines: list[str] = []
        if questions:
            m_lines.append(f"*Matched ({len(matched)})*" if en else f"*Cocok dengan stok ({len(matched)})*")
        for m in matched:
            unit = m["unit_read"] or m["item_unit"]
            # Show the precise catalogue spelling even for a case-only match.
            arrow = "" if m["name_read"].strip() == m["item_name"].strip() else f" → {m['item_name']}"
            has_money = Decimal(m["line_total"]) > 0
            money_s = _rp(m["line_total"], lang=lang) if has_money else ""
            base = f"✅ {Decimal(m['quantity']):g} {unit} {m['name_read']}{arrow}"
            if has_money and arrow and len(base) + 3 + len(money_s) > 38:
                m_lines.append(f"{base}\n   {money_s}")
            elif has_money:
                m_lines.append(f"{base} — {money_s}")
            else:
                m_lines.append(base)
        sections.append("\n".join(m_lines))

    if questions:
        q_lines = [f"*Needs check ({len(questions)})*" if en else f"*Perlu dicek ({len(questions)})*"]
        for q in questions:
            read = " ".join(x for x in (f"{Decimal(q['quantity']):g}", q["unit_read"], q["name_read"]) if x)
            paid = Decimal(str(q.get("line_total") or 0))
            q_lines.append(f"❓ {read}{', ' + _rp(paid, lang=lang) if paid > 0 else ''} — {q['reason']}")
        q_lines.append("_Will be skipped for stock unless you correct the name._" if en
                       else "_Akan dilewati dari stok, kecuali namanya kamu koreksi._")
        sections.append("\n".join(q_lines))

    meta: list[str] = []
    dt = _fmt_date(draft.get("date"), lang=lang)
    if draft["supplier_name"]:
        meta.append(f"Supplier: {draft['supplier_name']}" + (f" · {dt}" if dt else ""))
    elif draft["supplier_text"]:
        unlisted = (
            "(not in your supplier list yet — saved without a supplier)"
            if en else "(belum ada di daftar supplier — dicatat tanpa supplier)"
        )
        meta.append(f"Supplier: {draft['supplier_text']}" + (f" · {dt}" if dt else "") + f"\n_{unlisted}_")
    elif dt:
        meta.append(f"{'Date' if en else 'Tanggal'}: {dt}")
    if not dt:
        meta.append("_No date read: saved as today's._" if en else "_Tanggalnya tidak terbaca: dicatat hari ini._")
    if Decimal(draft["total_amount"]) > 0:
        meta.append(f"*Total: {_rp(draft['total_amount'], lang=lang)}*")
    if meta:
        sections.append("\n".join(meta))

    if draft.get("ambiguities"):
        sections.append("\n".join(f"⚠️ {a}" for a in draft["ambiguities"]))

    if include_confirm:
        n = len(matched)
        if not n and Decimal(draft["total_amount"]) > 0:
            # YA still records what was paid, so that is what the question says.
            tail = (
                "Nothing here goes into stock. Reply *YES* to record only the expense, type the item names to fix them, or reply *NO*."
                if en else
                "Belum ada yang masuk stok. Balas *YA* untuk mencatat pengeluarannya saja, tulis koreksi nama barangnya, atau balas *TIDAK*."
            )
        elif en:
            tail = (
                f"Reply *YES* to record {n} item {'line' if n == 1 else 'lines'} into stock, or type any correction."
                if n else "No matched lines to record yet — type the item names to fix them, or reply *NO* to cancel."
            )
        else:
            tail = (
                f"Balas *YA* untuk mencatat penerimaan {n} baris barang (stok bertambah), atau tulis koreksinya."
                if n else "Belum ada baris yang bisa dicatat — koreksi nama barangnya, atau balas *TIDAK* untuk batal."
            )
        sections.append(tail)
    return "\n\n".join(sections)


async def confirm_draft(
    session: AsyncSession, business: Business, draft: dict, image_path: str, parsed: dict,
    received_by: uuid.UUID | None = None,
) -> dict:
    """YA: one goods receipt for the matched lines (stock, ledger, cost,
    supplier history), the photo kept as a receipt row, the purchase recorded as
    an expense as before. Questions are skipped, and said so."""
    from datetime import datetime, timezone

    from app.models import Receipt
    from app.services.expenses import record_expense
    from app.services.receipts import _parse_date
    from app.services.receiving import GrLineSpec, receive_goods

    occurred_at = _parse_date(parsed.get("date")) or datetime.now(timezone.utc)
    supplier_id = uuid.UUID(draft["supplier_id"]) if draft.get("supplier_id") else None
    receipt = Receipt(
        business_id=business.id, image_url=image_path, parsed_data={**parsed, "draft": draft},
        supplier=(draft.get("supplier_text") or None), supplier_id=supplier_id,
        total_amount=_dec(draft.get("total_amount")) or None, occurred_at=occurred_at,
    )
    session.add(receipt)
    await session.flush()

    facts: dict = {"saved": True, "document_type": "receipt", "receipt_id": str(receipt.id),
                   "supplier": draft.get("supplier_name") or draft.get("supplier_text"),
                   "skipped": [q["name_read"] for q in draft["questions"]], "stock_effects": []}
    en = getattr(business, "language_preference", "id") == "en"
    capitalised = Decimal(0)
    if draft["matched"]:
        received = await receive_goods(
            session, business.id, supplier_id=supplier_id, received_by=received_by,
            notes=f"{'from receipt photo' if en else 'dari foto nota'} {image_path}", received_at=occurred_at,
            lines=[
                GrLineSpec(item_id=uuid.UUID(m["item_id"]), quantity=Decimal(m["quantity"]),
                           unit_cost=Decimal(m["unit_price"]), uom_id=uuid.UUID(m["uom_id"]) if m.get("uom_id") else None)
                for m in draft["matched"]
            ],
        )
        capitalised = Decimal(received.receipt.subtotal)
        facts["goods_receipt_id"] = str(received.receipt.id)
        facts["goods_receipt_number"] = received.receipt.number
        for line, m in zip(received.lines, draft["matched"]):
            item = await session.get(Item, line.item_id)
            facts["stock_effects"].append({
                "item": m["item_name"], "action": "added", "added": float(line.quantity_item_unit),
                "stock": float(item.current_stock) if item else None, "unit": m["item_unit"],
                "unit_cost": float(line.unit_cost_item_unit),
            })

    total = _dec(draft.get("total_amount"))
    if total > 0:
        # Books (M6-T6): the matched lines are already inventory (GoodsReceived);
        # only the remainder of the total — unmatched lines, rounding — is expensed.
        desc = (
            f"Receipt {draft.get('supplier_name') or draft.get('supplier_text') or 'purchase'}"
            if en else f"Nota {draft.get('supplier_name') or draft.get('supplier_text') or 'pembelian'}"
        )
        await record_expense(
            session, business.id, amount=total, category="bahan baku",
            description=desc,
            source="receipt", receipt_id=receipt.id, occurred_at=occurred_at, created_by=received_by,
            ledger_amount=max(total - capitalised, Decimal(0)),
        )
        facts["expense_recorded"] = True
        facts["total_amount"] = float(total)
    await session.flush()
    return facts  # the caller runs receipts.embed_saved once this is committed
