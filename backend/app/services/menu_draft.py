"""Menu photo → draft catalogue (roadmap M5-T5).

The same machinery as the invoice draft (M5-T4), pointed at onboarding: the
owner photographs the menu board, the model reads products, sizes and prices
(app/ai/vision.py::parse_menu_photo), this module turns that into a reviewable
draft parked in `pending_confirmations`, and one YA creates the items and their
variants. Products that already exist are reported as "sudah ada" and left
alone — a photo never silently reprices the catalogue. Unreadable prices are
questions, never guesses (the item is still created at price 0 only if the
owner confirms, and the summary says so).
"""
from __future__ import annotations

from decimal import Decimal, InvalidOperation

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Item
from app.services import catalog
from app.services.invoice_draft import _norm, match_item

DEFAULT_UNIT = "porsi"


def _dec(value) -> Decimal:
    try:
        return Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        return Decimal(0)


def _rp(value, lang: str = "id") -> str:
    formatted = f"Rp {Decimal(str(value)):,.0f}"
    return formatted if lang == "en" else formatted.replace(",", ".")


async def build_menu_draft(session: AsyncSession, business: Business, parsed: dict) -> dict:
    en = getattr(business, "language_preference", "id") == "en"
    default_size = "Regular" if en else "Standar"
    items = (await session.execute(select(Item).order_by(Item.name))).scalars().all()
    new_products: list[dict] = []
    existing: list[dict] = []
    questions: list[dict] = []
    for product in parsed.get("products", []) or []:
        name = str(product.get("name") or "").strip()
        if not name:
            continue
        variants = []
        for v in product.get("variants") or []:
            vname = str(v.get("name") or default_size).strip() or default_size
            if en and vname.lower() == "standar":
                vname = default_size
            price = _dec(v.get("price")) if v.get("price_written", True) else Decimal(0)
            variants.append({"name": vname, "price": str(price), "price_written": bool(v.get("price_written", True)) and price > 0})
        if not variants:
            variants = [{"name": default_size, "price": "0", "price_written": False}]
        match, _ = await match_item(session, name, items)
        entry = {"name": name, "category": str(product.get("category") or "").strip(), "variants": variants}
        if match is not None and _norm(match.name) == _norm(name):
            existing.append({**entry, "item_id": str(match.id), "item_name": match.name})
            continue
        unpriced = [v["name"] for v in variants if not v["price_written"]]
        if unpriced:
            reason = ("price unreadable for: " if en else "harga tidak terbaca untuk: ") + ", ".join(unpriced)
            questions.append({**entry, "reason": reason})
        new_products.append(entry)
    return {
        "kind": "menu_draft",
        "new_products": new_products,
        "existing": existing,
        "questions": questions,
        "unit": "serving" if en else DEFAULT_UNIT,
        "confidence": parsed.get("confidence"),
        "ambiguities": list(parsed.get("ambiguities") or []),
    }


def menu_draft_summary(draft: dict, lang: str = "id") -> str:
    en = lang == "en"
    new_products = draft["new_products"]
    existing = draft["existing"]
    questions = draft["questions"]
    ambiguities = list(draft.get("ambiguities") or [])
    has_groups = sum(bool(x) for x in (new_products, existing, questions or ambiguities)) > 1
    sections: list[str] = []

    if new_products:
        n_lines: list[str] = []
        if has_groups:
            n_lines.append(f"*New items ({len(new_products)})*" if en else f"*Menu baru ({len(new_products)})*")
        missing_single = "price unreadable" if en else "harga belum terbaca"
        missing_var = "unreadable" if en else "belum terbaca"
        for p in new_products:
            if len(p["variants"]) == 1:
                v = p["variants"][0]
                price = _rp(v["price"], lang=lang) if v["price_written"] else missing_single
                n_lines.append(f"🆕 {p['name']} — {price}")
            else:
                sizes = ", ".join(
                    f"{v['name']} {_rp(v['price'], lang=lang) if v['price_written'] else missing_var}"
                    for v in p["variants"]
                )
                n_lines.append(f"🆕 {p['name']} — {sizes}")
        sections.append("\n".join(n_lines))

    if existing:
        e_lines = ["*Already listed*" if en else "*Sudah ada*"]
        unchanged = "already in your item list, unchanged" if en else "sudah ada di daftar barang, tidak diubah"
        for e in existing:
            e_lines.append(f"↩️ {e['name']} — {unchanged}")
        sections.append("\n".join(e_lines))

    if questions or ambiguities:
        q_lines = ["*Needs check*" if en else "*Perlu dicek*"]
        for q in questions:
            q_lines.append(
                f"❓ {q['name']}: {q['reason']} — "
                + ("will be added at price 0 if you reply YES, or type the prices" if en else "akan dibuat dengan harga 0 kalau kamu balas YA, atau tulis harganya")
            )
        for a in ambiguities:
            q_lines.append(f"⚠️ {a}")
        sections.append("\n".join(q_lines))

    n = len(new_products)
    if n:
        tail = (
            f"Reply *YES* to create {n} new {'item' if n == 1 else 'items'}, or type any correction.\n"
            f"_Unit '{draft['unit']}', starting stock 0 — update stock later._"
            if en else
            f"Balas *YA* untuk membuat {n} barang baru, atau tulis koreksinya.\n"
            f"_Satuan '{draft['unit']}', stok awal 0 — isi stoknya nanti._"
        )
    else:
        tail = (
            "All products in this photo are already in your item list — nothing to add."
            if en else "Semua produk di foto ini sudah ada di daftar barang — tidak ada yang perlu dibuat."
        )
    sections.append(tail)
    return "\n\n".join(sections)


async def confirm_menu_draft(session: AsyncSession, business: Business, draft: dict) -> dict:
    """YA: create each new product as an item (stock 0, unit `porsi`) with its
    default variant at the first price and one variant per extra size."""
    is_en = getattr(business, "language_preference", "id") == "en"
    default_unit = "pcs" if is_en else DEFAULT_UNIT
    default_vname = "Regular" if is_en else "Standar"
    created: list[dict] = []
    for p in draft["new_products"]:
        first = p["variants"][0]
        item = Item(
            business_id=business.id, name=p["name"], unit=draft.get("unit") or default_unit,
            current_stock=Decimal(0), cost_price=Decimal(0), sell_price=Decimal(first["price"]),
        )
        session.add(item)
        await session.flush()
        default = await catalog.ensure_default_variant(session, item, default_name=default_vname)
        if _norm(first["name"]) not in (_norm(default_vname), ""):
            await catalog.update_variant(session, default, item, name=first["name"])
        variant_names = [first["name"]]
        for v in p["variants"][1:]:
            try:
                await catalog.create_variant(session, item, name=v["name"], sell_price=Decimal(v["price"]))
                variant_names.append(v["name"])
            except catalog.VariantInvalid:
                continue  # duplicate size name on the board: keep the first
        created.append({"item": item.name, "item_id": str(item.id), "variants": variant_names,
                        "price": float(first["price"])})
    return {
        "saved": True, "created": created, "created_count": len(created),
        "existing_skipped": [e["item_name"] for e in draft["existing"]],
        "unpriced": [q["name"] for q in draft["questions"]],
    }
