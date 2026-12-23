"""A receipt on the customer's WhatsApp, route A (till-7; decisions 4 and 5).

After paying, the customer scans a QR the till shows (or that is printed at the
foot of the paper receipt): `wa.me/<bot>?text=STRUK <code>`. WhatsApp opens
with the message ready; they tap send; the bot answers with the receipt.

* Free: the customer wrote first, so the reply is a service message inside
  the 24-hour window. No template, no approval; consent is the customer's own
  message.
* One bot number serves every café, so the code says whose receipt it is
  (receipt_delivery.py) and is unguessable: "STRUK 001" finds nothing.
* Lookups are rate-limited per sender, so the code space cannot be walked
  from one phone.
* The customer's number is not stored. The lookup is logged in `request_logs`
  only under the café that owns the receipt, without the number.
"""
from __future__ import annotations

import logging
import re
import time
from collections import deque
from decimal import Decimal

from app.core.db import tenant_session
from app.models import RequestLog

logger = logging.getLogger("whatsapp.receipts")

# "STRUK <anything>" is a receipt request, so a mistyped code is told "tidak
# ditemukan" rather than "belum terdaftar"; whether the code is real is decided
# by the lookup.
STRUK_RE = re.compile(r"^\s*(?:struk|receipt)\s+(\S{1,60})\s*$", re.IGNORECASE)

# A sender may look up this many receipts in this many seconds. A real
# customer sends one; a script walking codes is stopped long before it matters.
RATE_LIMIT = 5
RATE_WINDOW = 600
_recent: dict[str, deque[float]] = {}

NOT_FOUND = (
    "*Struk tidak ditemukan*\n"
    "Pindai ulang kode QR dari kasir, lalu kirim pesannya tanpa diubah ya.\n\n"
    "_Receipt not found. Please scan the QR code at the counter again and send the message unchanged._"
)
TOO_MANY = (
    "*Terlalu banyak permintaan struk*\n"
    "Nomor ini mencapai batas sementara. Coba lagi beberapa menit lagi ya.\n\n"
    "_Too many receipt requests from this number. Please try again in a few minutes._"
)

_MONTHS_ID = ("Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des")
_MONTHS_EN = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_ORDER_TYPE_ID = {"dine_in": "Makan di tempat", "takeaway": "Bawa pulang", "pickup": "Ojol", "delivery": "Antar kurir"}
_ORDER_TYPE_EN = {"dine_in": "Dine-in", "takeaway": "Takeaway", "pickup": "Delivery app", "delivery": "Delivery"}
_DIVIDER = "─" * 20


def receipt_code_in(text: str | None) -> str | None:
    """A code always has digits and a dash; a plain word ("struk matcha?") is the
    owner asking for a purchase receipt by item or supplier, not a code."""
    match = STRUK_RE.match(text or "")
    if not match or not re.search(r"[\d-]", match.group(1)):
        return None
    return match.group(1)


def _allowed(sender: str, now: float | None = None) -> bool:
    moment = time.monotonic() if now is None else now
    seen = _recent.setdefault(sender, deque())
    while seen and moment - seen[0] > RATE_WINDOW:
        seen.popleft()
    if len(seen) >= RATE_LIMIT:
        return False
    seen.append(moment)
    return True


def _rp(amount, lang: str = "id") -> str:
    d = Decimal(amount)
    sign = "-" if d < 0 else ""
    formatted = f"{sign}Rp {abs(d):,.0f}"
    return formatted if lang == "en" else formatted.replace(",", ".")


def _qty(amount, lang: str = "id") -> str:
    text = f"{Decimal(amount).normalize():f}"
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text if lang == "en" else text.replace(".", ",")


def _format_when(dt, lang: str = "id") -> str:
    months = _MONTHS_EN if lang == "en" else _MONTHS_ID
    clock = dt.strftime("%H:%M") if lang == "en" else dt.strftime("%H.%M")
    return f"{dt.day} {months[dt.month - 1]} {dt.year}, {clock}"


def receipt_text(view, web_url: str | None, lang: str = "id") -> str:
    """The receipt for a chat window: short lines, WhatsApp's own *bold*,
    _italic_, and > quote summary, no column alignment (the 48-column layout
    is for paper)."""
    from app.services.bills import table_key
    from app.services.business_profile import tax_line_label
    from app.services.printing import payment_label

    en = lang == "en"
    table_num = table_key(view.table_label)
    head = (f"{'TABLE' if en else 'MEJA'} {table_num.upper()} · ") if view.order_type == "dine_in" and table_num else ""
    out: list[str] = [f"*{view.business_name.upper()}*"]
    if view.business_address:
        out.append(f"_{view.business_address}_")
    contact = " · ".join(c for c in (view.business_phone, f"IG {view.business_instagram}" if view.business_instagram else None) if c)
    if contact:
        out.append(f"_{contact}_")
    out.append("")

    order_word = "ORDER" if en else "PESANAN"
    addon_word = "Add-on" if en else "Tambahan"
    out.append(f"*{head}{order_word} {view.order_no}*" + (f" · {addon_word} {view.batch_no}" if view.batch_no else ""))

    order_type = (_ORDER_TYPE_EN if en else _ORDER_TYPE_ID).get(view.order_type, "")
    when_str = _format_when(view.sold_at, lang=lang)
    is_voided = view.status == "voided"
    is_refunded = view.status == "refunded"
    is_reversed = is_voided or is_refunded

    meta_parts = []
    if not is_reversed:
        meta_parts.append("Paid" if en else "Lunas")
    if order_type:
        meta_parts.append(order_type)
    meta_parts.append(when_str)
    out.append(" · ".join(meta_parts))

    if is_reversed:
        out.append("")
        if en:
            tag = "VOIDED" if is_voided else "REFUNDED"
            out.append(f"> *{tag}* — This receipt is no longer active.")
        else:
            tag = "DIBATALKAN" if is_voided else "DIKEMBALIKAN"
            out.append(f"> *{tag}* — Struk ini tidak lagi berlaku.")

    positive_lines = [line for line in view.lines if Decimal(line.quantity) > 0]
    if positive_lines:
        out.append("")
        for line in positive_lines:
            qty_d = Decimal(line.quantity)
            qty = _qty(qty_d, lang=lang)
            name = f"{line.name} · {line.size}" if line.size else line.name
            unit_price = getattr(line, "unit_price", None)
            line_total = Decimal(line.line_total)
            # unit_price is all-in (modifiers included); a gap to line_total is the
            # line's own discount. Show the gross so the lines add up to Subtotal,
            # which is gross too; the discount sits under the line and in Diskon.
            gross = (Decimal(unit_price) * qty_d).quantize(Decimal("0.01")) if unit_price is not None else line_total
            line_discount = gross - line_total if gross > line_total else Decimal(0)
            out.append(f"{qty}× {name} — {_rp(gross if line_discount else line_total, lang=lang)}")
            sub = []
            if unit_price is not None and qty_d != 1:
                sub.append(f"{qty} × {_rp(unit_price, lang=lang)}")
            if line_discount:
                sub.append(f"{'discount' if en else 'diskon'} -{_rp(line_discount, lang=lang)}")
            if sub:
                out.append(f"   _{' · '.join(sub)}_")
            for m in line.modifiers:
                delta = Decimal(m.price_delta)
                out.append(f"   + {m.name}" + (f" (+{_rp(delta, lang=lang)})" if delta else ""))
            if line.notes:
                note = line.notes.strip()
                if re.match(r"^promo:\s*", note, re.IGNORECASE):
                    note = "Promo: " + re.sub(r"^promo:\s*", "", note, flags=re.IGNORECASE)
                out.append(f"   _{note}_")

    discount_d = Decimal(view.discount_total or 0)
    promo_d = Decimal(view.promo_total or 0)
    voucher_d = Decimal(view.voucher_total or 0)
    service_d = Decimal(view.service_charge or 0)
    delivery_d = Decimal(view.delivery_fee or 0)
    tax_d = Decimal(view.tax_total or 0)
    rounding_d = Decimal(view.rounding or 0)
    promo_names = getattr(view, "promo_names", None) or []
    voucher_code = getattr(view, "voucher_code", None)
    subtotal_val = getattr(view, "subtotal", None)

    has_charges = any(v != 0 for v in (discount_d, promo_d, voucher_d, service_d, delivery_d, tax_d, rounding_d))
    out.append(_DIVIDER if positive_lines or has_charges else "")

    if has_charges:
        if subtotal_val is not None:
            out.append(f"Subtotal: {_rp(subtotal_val, lang=lang)}")
        if discount_d != 0:
            out.append(f"{'Discount' if en else 'Diskon'}: -{_rp(discount_d, lang=lang)}")
        if promo_d != 0:
            out.append(f"Promo: -{_rp(promo_d, lang=lang)}")
            if promo_names:
                out.append(f"_{', '.join(promo_names)}_")
        if voucher_d != 0:
            v_label = f"Voucher ({voucher_code})" if voucher_code else "Voucher"
            out.append(f"{v_label}: -{_rp(voucher_d, lang=lang)}")
        if service_d != 0:
            out.append(f"Service: {_rp(service_d, lang=lang)}")
        if delivery_d != 0:
            out.append(f"{'Delivery fee' if en else 'Ongkos kirim'}: {_rp(delivery_d, lang=lang)}")
        if tax_d != 0:
            t_label = tax_line_label(view.tax_label, view.tax_rate, view.tax_inclusive, lang="en" if en else "id")
            out.append(f"{t_label}: {_rp(tax_d, lang=lang)}")
        if rounding_d != 0:
            r_prefix = "+" if rounding_d > 0 else ""
            out.append(f"{'Rounding' if en else 'Pembulatan'}: {r_prefix}{_rp(rounding_d, lang=lang)}")
        out.append("")

    out.append(f"> *Total: {_rp(view.total, lang=lang)}*")
    for p in view.payments:
        if Decimal(p.amount) <= 0:
            continue
        text = f"{payment_label(p, lang=lang)} {_rp(p.amount, lang=lang)}"
        if p.method == "cash" and p.tendered and Decimal(p.tendered) > Decimal(p.amount):
            if en:
                text += f" · received {_rp(p.tendered, lang=lang)} · change {_rp(Decimal(p.tendered) - Decimal(p.amount), lang=lang)}"
            else:
                text += f" · diterima {_rp(p.tendered, lang=lang)} · kembali {_rp(Decimal(p.tendered) - Decimal(p.amount), lang=lang)}"
        out.append(f"> {text}")

    savings = discount_d + promo_d + voucher_d
    if not is_reversed and savings > 0:
        out.append(f"> _{'You saved' if en else 'Hemat'} {_rp(savings, lang=lang)}_")

    if is_reversed:
        neg_payments = [p for p in view.payments if Decimal(p.amount) < 0]
        if neg_payments:
            rev_parts = ", ".join(f"{payment_label(p, lang=lang)} {_rp(abs(Decimal(p.amount)), lang=lang)}" for p in neg_payments)
            net_paid = max(Decimal(0), sum((Decimal(p.amount) for p in view.payments), Decimal(0)))
            if en:
                verb = "Reversed" if is_voided else "Refunded"
                out.append(f"> _{verb}: {rev_parts} · Net {_rp(net_paid, lang='en')}_")
            else:
                out.append(f"> _Dikembalikan: {rev_parts} · Neto {_rp(net_paid)}_")

    out.append("")
    footer = (getattr(view, "receipt_footer", None) or "").strip()
    if footer:
        out.append(f"_{footer}_")
    if web_url:
        out.append(f"{'Full receipt' if en else 'Struk lengkap'}: {web_url}")
    if en:
        closing = "Thank you for visiting!"
    else:
        closing = "Terima kasih sudah mampir!"
    out.append(f"_Ref {view.number} · {closing}_")
    return "\n".join(out)


async def answer_receipt_request(sender: str, code: str, send) -> str:
    """Look the code up and reply. Returns the intent for the caller's log line.
    `send` is the client's send_text, passed in so the processor's own import
    (and its tests' patch) is the one used."""
    from app.api.pos import receipt_view
    from app.core.config import get_settings
    from app.services.receipt_delivery import find_order_by_code, normalize_code, web_path

    start = time.perf_counter()
    if not _allowed(sender):
        await send(sender, TOO_MANY)
        return "receipt_rate_limited"
    found = await find_order_by_code(code)
    if found is None:
        await send(sender, NOT_FOUND)
        return "receipt_not_found"
    business_id, order_id = found
    async with tenant_session(business_id) as session:
        view = await receipt_view(session, business_id, order_id)
    from zoneinfo import ZoneInfo

    from app.models import Business
    from app.core.db import plain_session

    async with plain_session() as session:
        business = await session.get(Business, business_id)
    lang = "en" if (business and business.language_preference == "en") else "id"
    view = view.model_copy(update={"sold_at": view.sold_at.astimezone(ZoneInfo(business.timezone if business else "Asia/Jakarta"))})
    origin = (get_settings().frontend_origin or "").rstrip("/")
    body = receipt_text(view, f"{origin}{web_path(normalize_code(code))}" if origin else None, lang=lang)
    if lang == "en":
        await send(sender, body, lang="en")
    else:
        await send(sender, body)
    try:
        async with tenant_session(business_id) as session:
            session.add(RequestLog(
                business_id=business_id, channel="whatsapp", path="receipt", raw_query=f"STRUK {normalize_code(code)}",
                classified_intent="receipt_lookup", latency_ms=int((time.perf_counter() - start) * 1000), status="ok",
            ))
    except Exception:
        logger.exception("Failed to write the receipt request log")
    return "receipt_lookup"
