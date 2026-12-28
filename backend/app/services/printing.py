"""Printing (prt-3): what paper the café needs, routed to the right printer.

Two printers, fixed by the room:

  front    beside the cashier and barista: the customer's receipt, and a
           separate Bar slip with only the Bar items
  kitchen  15-20 metres back: the Dapur slip with only the Dapur items

A paid financial order produces, in its own transaction, one receipt job and
one preparation slip per station that has items. A station with nothing to
make gets no slip. A paid addition is its own financial order, so it gets its
own receipt and slips with **only its items**, headed with the original's
service number and its batch ("Pesanan 042 · Tambahan 1"); the original's
slips are never produced again as new work.

A job's `document` is frozen at creation, printer-neutral blocks that a
browser can draw and a print bridge can turn into ESC/POS. Nothing here speaks
to hardware and nothing here claims paper exists: a job is *printed* only when
a device reports it or a person confirms it.

Cancelling a paid order cannot un-print a slip. If a slip may already be on
paper (taken by a device, printed, or failed), a BATAL notice goes to the same
printer. A slip still waiting in the queue is withdrawn instead, because nobody
has seen it.

Open bills (bill-1). A dine-in table orders, eats and orders again before it
pays. Each *send* is a batch: its Bar and Dapur slips carry only that batch's
items (TAMBAHAN and "Tambahan n" from the second send on), and the front
printer gives a *nota* for the table, the new items with prices, the running
total and BELUM DIBAYAR. When a bill that was sent is paid, only the receipt
prints; whatever was still unsent goes out as one last batch of slips first.
A sent item that is cancelled gets a BATAL notice naming only that item, or its
slip is withdrawn if nothing has taken it and nothing else is on it.

When a sent bill changes table, each printer that may have paper of it gets a
short PINDAH MEJA slip (old table, new table, order number); whatever has not
been printed yet comes out with the new table (table_moved).
"""
from __future__ import annotations

import re
import unicodedata
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal
from types import SimpleNamespace
from zoneinfo import ZoneInfo

from sqlalchemy import case, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Business, Order, PrintDevice, PrintJob, Staff
from app.services.at_hand import held_in

# till-9: "pickup" is an online-delivery app's driver (GoFood, GrabFood, ShopeeFood).
SERVICE_LABEL = {"dine_in": "Makan di sini", "takeaway": "Bawa pulang", "pickup": "Ojol", "delivery": "Antar kurir kafe"}
SERVICE_LABEL_EN = {"dine_in": "Dine in", "takeaway": "Takeaway", "pickup": "Delivery app", "delivery": "Cafe delivery"}
STATION_TITLE = {"bar": "BAR", "kitchen": "DAPUR"}
STATION_TITLE_EN = {"bar": "BAR", "kitchen": "KITCHEN"}
STATION_PRINTER = {"bar": "front", "kitchen": "kitchen"}
TICKET_KIND = {"bar": "bar_ticket", "kitchen": "kitchen_ticket"}
CANCEL_KIND = {"bar": "bar_cancel", "kitchen": "kitchen_cancel"}
# A PINDAH MEJA slip travels as an ordinary bar_ticket or kitchen_ticket job, kinds the
# database and the version before it know; only its document says what it is.
MOVE_KINDS = ("bar_move", "kitchen_move")
# A device that took a job and has not reported back within this long leaves
# the outcome unknown: the screen says so rather than guessing.
UNCERTAIN_AFTER = timedelta(seconds=90)
# A job nobody printed for this long is *held* (prt-8): no device may take it
# until a person decides, so a printer that comes back after an outage does not
# pour out old orders as if they were new work. The person either lets it
# through (it prints marked TERLAMBAT) or withdraws it.
HOLD_AFTER = timedelta(minutes=15)
# A bridge reports its printer about every 30 seconds; after this long without
# word the till stops trusting the last report.
DEVICE_SILENT_AFTER = timedelta(seconds=90)


class PrintInvalid(Exception):
    """code: not_found · state (the job is not in a state that allows this) ·
    stale (a device answered for a claim it no longer holds)."""

    def __init__(self, code: str, status: str | None = None):
        self.code, self.status = code, status


# ── Identity on paper ────────────────────────────────────────────────────────


def _label(order: Order) -> str:
    return f"{order.service_number:03d}" if order.service_number is not None else f"#{str(order.id)[-4:].upper()}"


def _lang_of(business: Business | None) -> str:
    return "en" if (business is not None and getattr(business, "language_preference", "id") == "en") else "id"


def _table_name(label: str | None, lang: str = "id") -> str | None:
    from app.services.bills import bare_table

    table = re.sub(r"\s+", " ", bare_table(label))
    return f"{'TABLE' if lang == 'en' else 'MEJA'} {table.upper()}" if table else None


def _number(order: Order, lang: str = "id") -> str:
    return f"{'Order' if lang == 'en' else 'Pesanan'} {_label(order)}"


def _who_blocks(order: Order, *, lang: str = "id") -> list[dict]:
    """The table over the order number, or the number alone."""
    table = _table_name(order.table_label, lang) if order.order_type == "dine_in" else None
    if table is None:
        return [{"t": "banner", "text": _number(order, lang).upper()}]
    return [{"t": "banner", "text": table}, {"t": "line", "text": _number(order, lang), "style": "bold", "size": "large"}]


def heading_blocks(order: Order, batch: int | None = None, *, lang: str = "id") -> list[dict]:
    """"MEJA 7" / "TABLE 7" over "Pesanan 042" / "Order 042" for dine-in with a table;
    otherwise "PESANAN 042" / "ORDER 042". The batch and a driver reference follow,
    never replace. `batch` overrides the order's own (an open bill's later sends)."""
    en = lang == "en"
    batch = order.batch_no if batch is None else batch
    blocks = _who_blocks(order, lang=lang)
    if batch:
        blocks.append({"t": "line", "text": f"{'Add-on' if en else 'Tambahan'} {batch}", "style": "bold", "size": "large"})
    if order.external_ref:
        blocks.append({"t": "line", "text": f"Driver: {order.external_ref}", "style": "bold"})
    return blocks


def ticket_ref(order: Order, station: str, batch: int | None = None) -> str:
    """The slip's own reference: service number, station letter, batch."""
    letter = {"bar": "B", "kitchen": "D", "nota": "N"}[station]
    return f"{_label(order).lstrip('#')}-{letter}{(order.batch_no if batch is None else batch) or 0}"


async def _local(session: AsyncSession, business_id: uuid.UUID, at: datetime) -> datetime:
    business = await session.get(Business, business_id)
    return at.astimezone(ZoneInfo(business.timezone if business else "Asia/Jakarta"))


def _whole(amount) -> Decimal:
    """Rupiah as paper writes it: half goes up, as in the calculation."""
    return Decimal(amount or 0).quantize(Decimal(1), rounding=ROUND_HALF_UP)


def _whole_rows(amounts) -> list[Decimal]:
    """Item rows in whole rupiah that make the Subtotal printed under them: two times
    2.187,50 is 2.188 and 2.187. Amounts without cents stay as they are."""
    out, running = [], Decimal(0)
    for amount in amounts:
        out.append(_whole(running + Decimal(amount)) - _whole(running))
        running += Decimal(amount)
    return out


def _rp(amount, lang: str = "id") -> str:
    d = _whole(amount)
    sign = "-" if d < 0 else ""
    formatted = f"{sign}Rp {abs(d):,.0f}"
    return formatted if lang == "en" else formatted.replace(",", ".")


# ── Documents ────────────────────────────────────────────────────────────────


@dataclass
class JustSold:
    """A sale the way its paper reads it, without asking the database for what was written a moment ago."""

    receipt: dict                                  # as orders.load_receipt gives it
    kitchen: list                                  # as kitchen._lines_of gives it
    stations: dict[uuid.UUID, str | None]


def _just_sold(session: AsyncSession, order: Order, created, customer) -> JustSold | None:
    from app.services.kitchen import KitchenLine

    hand = held_in(session)
    if hand is None or not all(hand.has(cl.line.item_id) for cl in created.lines):
        return None
    sold = JustSold(receipt={
        "order": order, "staff_name": hand.staff.name if order.staff_id is not None and hand.staff is not None else None,
        "customer_name": customer.name if customer is not None else None, "lines": [], "payments": created.payments,
    }, kitchen=[], stations={})
    for cl in created.lines:
        sizes = hand.variants[cl.line.item_id]
        variant = next((v for v in sizes if v.id == cl.line.variant_id), None)
        # The size is written whenever the product has sizes, as in load_receipt and on the kitchen's screen.
        size = variant.name if variant is not None and (not variant.is_default or len(sizes) > 1) else None
        sold.receipt["lines"].append({
            "line": cl.line, "item_name": cl.item_name, "variant_name": variant.name if variant is not None else None, "size": size,
            "modifiers": cl.modifiers,
        })
        sold.kitchen.append(KitchenLine(
            name=f"{cl.item_name} · {size}" if size else cl.item_name, quantity=Decimal(cl.line.quantity),
            modifiers=[m.name for m in cl.modifiers], notes=cl.line.notes, line_id=cl.line.id, item_name=cl.item_name, size=size,
        ))
        sold.stations[cl.line.id] = cl.line.prep_station
    return sold


async def _station_lines(session: AsyncSession, order: Order, station: str, sold: JustSold | None = None) -> list:
    """The order's own positive lines for one station. An item with no station
    set is sent to the front (bar), where someone can walk it back."""
    from app.services.kitchen import _lines_of
    from app.models import OrderLine

    stations = sold.stations if sold is not None else dict((await session.execute(
        select(OrderLine.id, OrderLine.prep_station).where(OrderLine.order_id == order.id, OrderLine.quantity > 0)
    )).all())
    out = []
    for line in sold.kitchen if sold is not None else await _lines_of(session, order):
        st = stations.get(line.line_id)
        routed = "bar" if st is None else st
        if routed == station:
            line.unassigned = st is None
            out.append(line)
    return out


def _item_blocks(lines, *, lang: str = "id") -> list[dict]:
    flag_text = "STATION NOT SET" if lang == "en" else "TUJUAN BELUM DIATUR"
    blocks = []
    for l in lines:
        blocks.append({
            "t": "item", "qty": _qty(l.quantity), "name": l.item_name or l.name, "size": l.size,
            "modifiers": list(l.modifiers), "notes": l.notes,
            "flag": flag_text if getattr(l, "unassigned", False) else None,
        })
    return blocks


def _qty(q) -> str:
    q = Decimal(q)
    return str(int(q)) if q == q.to_integral_value() else f"{q.normalize()}"


def _slip(order: Order, station: str, lines, *, when: datetime, batch: int, cancel: bool = False,
          cancel_text: str | None = None,
          reason: str | None = None, lang: str = "id") -> dict:
    en = lang == "en"
    if cancel_text is None:
        cancel_text = (
            "This order was cancelled after the slip was printed. Check with the cashier."
            if en else "Pesanan ini dibatalkan setelah slip dicetak. Konfirmasi ke kasir."
        )
    station_title = (STATION_TITLE_EN if en else STATION_TITLE)[station]
    service_labels = SERVICE_LABEL_EN if en else SERVICE_LABEL
    blocks: list[dict] = [{"t": "title", "text": station_title}]
    if cancel:
        blocks.append({"t": "label", "text": "CANCELLED" if en else "BATAL"})
    elif batch:
        blocks.append({"t": "label", "text": "ADD-ON" if en else "TAMBAHAN"})
    blocks += heading_blocks(order, batch, lang=lang)
    blocks.append({"t": "kv", "left": service_labels.get(order.order_type, order.order_type), "right": when.strftime("%H:%M" if en else "%H.%M")})
    blocks.append({"t": "kv", "left": f"Ref {ticket_ref(order, station, batch)}", "right": when.strftime("%d/%m")})
    blocks.append({"t": "rule"})
    if cancel:
        blocks.append({"t": "text", "text": "DO NOT MAKE / STOP:" if en else "JANGAN DIBUAT / HENTIKAN:", "style": "bold"})
    blocks += _item_blocks(lines, lang=lang)
    note = paper_text((order.cart or {}).get("note") or "")
    if note and not cancel:
        blocks += [{"t": "rule"}, {"t": "note", "text": f"{'Order note' if en else 'Catatan pesanan'}: {note}"}]
    if cancel:
        blocks += [{"t": "rule"}, {"t": "text", "text": cancel_text, "style": "bold"}]
        if reason:
            blocks.append({"t": "note", "text": f"{'Reason' if en else 'Alasan'}: {reason}"})
    return {"v": 1, "kind": CANCEL_KIND[station] if cancel else TICKET_KIND[station], "station": station, "blocks": blocks}


async def render_ticket(session: AsyncSession, order: Order, station: str, *, cancel: bool = False, sold: JustSold | None = None) -> dict | None:
    """A preparation slip: no prices, no payment, no customer details — the
    table or number, the service, the time, the reference, and exactly what to
    make with every choice written out."""
    lines = await _station_lines(session, order, station, sold)
    if not lines:
        return None
    business = await session.get(Business, order.business_id)
    when = await _local(session, order.business_id, order.sold_at)
    return _slip(order, station, lines, when=when, batch=order.batch_no or 0, cancel=cancel, lang=_lang_of(business))


async def render_receipt(session: AsyncSession, order: Order, sold: JustSold | None = None) -> dict:
    """The customer's receipt: everything bought, with prices and payment.

    till-12 (owner's feedback, 2 Oct 2026), laid out the way established cafés
    print theirs: the café's logo (its signage lettering, when turned on) or
    name, the address and contacts; the order number large between double
    rules — what the customer listens for; the details as label and value;
    each item on its own line with "2 x @15.000" and the amount; the count of
    items; Subtotal, the tax by its own name ("PB1 10%"), the TOTAL set apart
    between double rules; the payment and change; the café's own closing line;
    thanks; the WhatsApp QR when live; the internal reference small at the foot."""
    from app.services.billing import tax_terms
    from app.services.business_profile import tax_line_label
    from app.services.orders import load_receipt, order_number
    from app.services.pricing import pricing_config

    data = sold.receipt if sold is not None else await load_receipt(session, business_id=order.business_id, order_id=order.id)
    business = await session.get(Business, order.business_id)
    lang = _lang_of(business)
    en = lang == "en"
    config = await pricing_config(session, order.business_id)
    tax_inclusive, tax_rate = tax_terms(order, config)
    when = await _local(session, order.business_id, order.sold_at)
    service_labels = SERVICE_LABEL_EN if en else SERVICE_LABEL
    blocks: list[dict] = brand_blocks(business)
    blocks.append({"t": "rule", "style": "double"})
    blocks += heading_blocks(order, lang=lang)
    blocks.append({"t": "rule", "style": "double"})
    blocks.append({"t": "kv", "left": "Date" if en else "Tanggal", "right": when.strftime("%d/%m/%Y %H:%M" if en else "%d/%m/%Y %H.%M")})
    blocks.append({"t": "kv", "left": "Type" if en else "Jenis", "right": service_labels.get(order.order_type, order.order_type)})
    if data["staff_name"]:
        blocks.append({"t": "kv", "left": "Cashier" if en else "Kasir", "right": data["staff_name"]})
    if data.get("customer_name"):
        blocks.append({"t": "kv", "left": "Customer" if en else "Pelanggan", "right": data["customer_name"]})
    blocks.append({"t": "rule"})
    from app.services.kitchen import _lines_of

    sized = {l.line_id: l for l in (sold.kitchen if sold is not None else await _lines_of(session, order))}
    count = Decimal(0)
    sold = [entry for entry in data["lines"] if Decimal(entry["line"].quantity) > 0]
    # Before its discount: what comes off is said once, under the Subtotal these lines add up to.
    # Each as it was calculated, so rounded by itself where the café has no cents.
    amounts = _whole_rows(Decimal(e["line"].line_total) + Decimal(e["line"].line_discount or 0) for e in sold)
    for entry, amount in zip(sold, amounts):
        line = entry["line"]
        count += Decimal(line.quantity)
        k = sized.get(line.id)
        blocks.append({
            "t": "item_priced", "qty": _qty(line.quantity), "name": entry["item_name"], "size": k.size if k else None,
            "unit_price": _num(line.unit_price, lang=lang),
            "modifiers": [m.name + (f" +{_rp(m.price_delta, lang=lang)}" if Decimal(m.price_delta) else "") for m in entry["modifiers"]],
            "notes": line.notes, "amount": _num(amount, lang=lang),
        })
    blocks.append({"t": "rule"})
    blocks.append({"t": "kv", "left": "Items" if en else "Total item", "right": _qty(count)})
    blocks += charge_blocks(order, tax_line_label(config.tax_label, tax_rate, tax_inclusive, lang=lang), lang=lang)
    blocks += [
        {"t": "rule", "style": "double"},
        {"t": "total", "left": "TOTAL", "right": _rp(order.total, lang=lang)},
        {"t": "rule", "style": "double"},
    ]
    blocks += payment_blocks(data["payments"], lang=lang)
    blocks.append({"t": "rule"})
    if order.order_type != "dine_in":
        blocks.append({"t": "text", "text": "Please show your order number at pickup." if en else "Sebutkan nomor pesanan saat mengambil.", "align": "center"})
    if business is not None and (business.receipt_footer or "").strip():
        blocks.append({"t": "text", "text": business.receipt_footer.strip(), "align": "center"})
    blocks.append({"t": "text", "text": "Thank you!" if en else "Terima kasih!", "align": "center", "style": "bold"})
    # till-7, route A: once the bot's number is live, the paper carries the QR
    # that opens WhatsApp with "STRUK <code>" ready, so the customer can keep
    # the receipt on their phone too.
    from app.services.receipt_delivery import ensure_receipt_code, whatsapp_link, whatsapp_live

    if whatsapp_live():
        code = await ensure_receipt_code(session, order)
        blocks += [
            {"t": "qr", "data": whatsapp_link(code, lang="en") if en else whatsapp_link(code)},
            {"t": "text", "text": "Save receipt on WhatsApp: scan, then send the message" if en else "Simpan struk di WhatsApp: pindai, lalu kirim pesannya", "align": "center"},
        ]
    blocks.append({"t": "text", "text": f"Ref {order_number(order.id)}", "align": "center"})
    return {"v": 1, "kind": "receipt", "blocks": blocks}


def charge_blocks(order: Order, tax_label: str, *, lang: str = "id") -> list[dict]:
    """Subtotal, what came off, what was added, the tax by its name — each only
    when it is not zero; Subtotal only when it differs from the total."""
    en = lang == "en"
    without_tax = Decimal(order.subtotal) - (order.discount_total or 0) - (order.promo_total or 0) - (order.voucher_total or 0) \
        + (order.service_charge or 0) + (order.delivery_fee or 0) + (order.rounding or 0)
    inclusive = without_tax == Decimal(order.total)      # the tax is in the prices, so its row is not added
    # A café that rounds its totals keeps cents in the tax. Paper has none, so its
    # Pembulatan is what is left between the rows as printed and the total.
    rounding = _whole(order.total) - (
        _whole(order.subtotal) - _whole(order.discount_total) - _whole(order.promo_total) - _whole(order.voucher_total)
        + _whole(order.service_charge) + _whole(order.delivery_fee) + (0 if inclusive else _whole(order.tax_total))
    ) if Decimal(order.rounding or 0) else Decimal(0)
    rows = (
        (("Subtotal", order.subtotal, ""), ("Discount", order.discount_total, "-"), ("Promo", order.promo_total, "-"),
         ("Voucher", order.voucher_total, "-"), ("Service", order.service_charge, ""),
         ("Delivery fee", order.delivery_fee, ""), (tax_label, order.tax_total, ""),
         ("Rounding", rounding, ""))
        if en else
        (("Subtotal", order.subtotal, ""), ("Diskon", order.discount_total, "-"), ("Promo", order.promo_total, "-"),
         ("Voucher", order.voucher_total, "-"), ("Service", order.service_charge, ""),
         ("Ongkos kirim", order.delivery_fee, ""), (tax_label, order.tax_total, ""),
         ("Pembulatan", rounding, ""))
    )
    out: list[dict] = []
    for label, value, sign in rows:
        if Decimal(value or 0) != 0 and (label != "Subtotal" or Decimal(order.subtotal) != Decimal(order.total)):
            out.append({"t": "kv", "left": label, "right": f"{sign}{_rp(value, lang=lang)}"})
    return out


def _num(amount, lang: str = "id") -> str:
    """Money without 'Rp', for item lines: '15.000' (id) or '15,000' (en)."""
    formatted = f"{_whole(amount):,.0f}"
    return formatted if lang == "en" else formatted.replace(",", ".")


def brand_blocks(business: Business | None) -> list[dict]:
    """The top of anything the customer takes away (till-12): the café's logo
    when it has one turned on — the name rides along for a printer that cannot
    draw it — else the name; then the address and contacts."""
    from app.services.business_profile import logo_bitmap

    name = (business.name if business else "").upper()
    logo = logo_bitmap(business.receipt_logo if business is not None else None)
    if logo:
        blocks: list[dict] = [{"t": "logo", "text": name, "width": logo.get("width"), "height": logo.get("height"),
                               "bits": logo.get("bits")}]
    else:
        blocks = [{"t": "title", "text": name}]
    return blocks + _cafe_details(business)


PAYMENT_LABEL = {"cash": "Tunai", "qris": "QRIS", "points": "Poin", "transfer": "Transfer", "card": "Kartu", "ewallet": "E-wallet",
                 "other": "Lainnya"}
PAYMENT_LABEL_EN = {"cash": "Cash", "qris": "QRIS", "points": "Points", "transfer": "Transfer", "card": "Card", "ewallet": "E-wallet",
                    "other": "Other"}
# till-9: an ojol order the customer paid inside the app.
APP_PAID_REFERENCE = "ojol"


def payment_label(p, lang: str = "id") -> str:
    """A payment's name on a receipt: an ojol order paid in the app says so."""
    if p.method == "other" and getattr(p, "reference", None) == APP_PAID_REFERENCE:
        return "Paid in app" if lang == "en" else "Dibayar aplikasi"
    labels = PAYMENT_LABEL_EN if lang == "en" else PAYMENT_LABEL
    return labels.get(p.method, str(p.method).upper())


def payment_blocks(payments, *, lang: str = "id") -> list[dict]:
    """Each payment by name; for cash the customer handed over more than the
    bill, what they gave and what they got back (till-5a)."""
    en = lang == "en"
    out: list[dict] = []
    for p in payments:
        if Decimal(p.amount) <= 0:
            continue
        out.append({"t": "kv", "left": payment_label(p, lang=lang), "right": _rp(p.amount, lang=lang)})
        tendered = getattr(p, "tendered", None)
        if p.method == "cash" and tendered is not None and Decimal(tendered) > Decimal(p.amount):
            out.append({"t": "kv", "left": "Received" if en else "Diterima", "right": _rp(tendered, lang=lang)})
            out.append({"t": "kv", "left": "Change" if en else "Kembali", "right": _rp(Decimal(tendered) - Decimal(p.amount), lang=lang)})
    return out


def _cafe_details(business: Business | None) -> list[dict]:
    """Address, then phone and Instagram on one line, under the name."""
    if business is None:
        return []
    out: list[dict] = []
    if (business.address or "").strip():
        out.append({"t": "text", "text": business.address.strip(), "align": "center"})
    contact = [c for c in ((business.contact_phone or "").strip(), (business.instagram or "").strip()) if c]
    if contact:
        out.append({"t": "text", "text": " · ".join(
            c if not c.startswith("@") else f"IG {c}" for c in contact
        ), "align": "center"})
    return out


# ── Letters a printer can print ──────────────────────────────────────────────

# Smiles, thanks, hearts: decoration, with their skin tones, and the frame of a
# keycap digit. Anything else a guest may mean (a crossed out onion, a flame, an
# angry face behind "bawang") stays and prints as the bridge's "?", so somebody asks.
_DECORATION = re.compile("[\U0001F600-\U0001F611\U0001F613-\U0001F615\U0001F617-\U0001F61F\U0001F622\U0001F625-\U0001F640"
                         "\U0001F642-\U0001F644\U0001F646-\U0001F64C\U0001F64F\U0001F917\U0001F923\U0001F929\U0001F970"
                         "\U0001F44B-\U0001F44D\U0001F44F\U0001F493\U0001F495-\U0001F49F\U0001F389\u2728\u2764\u2665\u263A"
                         "\U0001F3FB-\U0001F3FF\u20E3]")
# Joiners, direction marks, variation marks: nobody sees them, they come along when pasted.
_INVISIBLE = re.compile("[\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF\U000E0000-\U000E01EF]")
# ½ ² ①: signs the bridge turns into bare digits, so "1½" would print as "112".
_NUMBER_SIGN = "".join(c for c in map(chr, range(0xB2, 0x1F10B))
                       if not c.isdecimal() and unicodedata.normalize("NFKD", c)[0] in "0123456789")
_BESIDE_NUMBER = re.compile(f"(?<=[\\d{_NUMBER_SIGN}])(?=[{_NUMBER_SIGN}])|(?<=[{_NUMBER_SIGN}])(?=\\d)")
_WRITTEN_OUT = str.maketrans({c: unicodedata.normalize("NFKD", c).replace("\u2044", "/") for c in _NUMBER_SIGN}
                             # The bridge drops the stroke: "≠" would print as "=".
                             | {"≠": "!=", "≮": "?", "≯": "?", "≤": "<=", "≥": ">=", "\u2044": "/"}
                             | dict.fromkeys("\u2010\u2011\u2012\u2212", "-"))


def paper_text(text: str) -> str:
    """The bridge at the café prints plain ASCII and is not updated from here: it
    turns "½ es" into "12 es" and an emoji into "?", so "tidak pedas 🙏" reads as
    a question. Written out here, before the slip enters the queue. What is taken
    out between two words or numbers leaves a space: "1👍2" is not twelve."""
    if text.isascii():
        return text
    out = unicodedata.normalize("NFC", _INVISIBLE.sub("", text))
    out = _BESIDE_NUMBER.sub(" ", out).translate(_WRITTEN_OUT)
    out = re.sub(r"\s", " ", _DECORATION.sub(" ", out))
    if out == text:
        return text
    return re.sub("(?<=\\S) {2,}", " ", out if text[0].isspace() else out.lstrip()).rstrip()


def _paper_block(block: dict) -> dict:
    return {k: paper_text(v) if isinstance(v, str) else [paper_text(x) for x in v] if isinstance(v, list) else v
            for k, v in block.items()}


# ── The queue ────────────────────────────────────────────────────────────────


async def _add_jobs(session, order: Order, papers: list[dict], *, staff_id=None, brand_new: bool = False) -> list[PrintJob]:
    """`brand_new`: the order did not exist before this transaction, so nothing can be queued for it; the caller flushes."""
    there = {} if brand_new or not papers else {j.dedupe_key: j for j in (await session.execute(
        select(PrintJob).where(PrintJob.dedupe_key.in_([p["key"] for p in papers])))).scalars()}
    jobs = []
    for p in papers:
        job = there.get(p["key"])
        if job is None:
            document = {**p["document"], "blocks": [_paper_block(b) for b in p["document"]["blocks"]]}
            job = PrintJob(id=uuid.uuid4(), business_id=order.business_id, order_id=order.id, printer=p["printer"], kind=p["kind"],
                           copy=p.get("copy", "original"), reprint_of=p.get("reprint_of"), dedupe_key=p["key"], document=document,
                           created_by=staff_id)
            session.add(job)
        jobs.append(job)
    if not brand_new:
        await session.flush()
    return jobs


async def _add_job(session, order: Order, *, staff_id=None, **paper) -> PrintJob:
    return (await _add_jobs(session, order, [paper], staff_id=staff_id))[0]


def _receipt_paper(order: Order, document: dict) -> dict:
    return {"printer": "front", "kind": "receipt", "document": document, "key": f"{order.id}:receipt"}


async def enqueue_for_paid_order(session: AsyncSession, order: Order, *, staff_id: uuid.UUID | None = None,
                                 created=None, customer=None) -> list[PrintJob]:
    """Called inside the payment's transaction. One receipt, one slip per
    station with items. Keyed on the financial order, so no retry can add a
    second copy. A backdated paper sale was served long ago and prints nothing.
    `created`: the sale as `create_order` just wrote it, with its `customer`."""
    if order.entry_source != "live":
        return []
    # till-5b: a café that asks first prints the customer's receipt only when
    # the cashier taps Kertas (enqueue_receipt); its slips always print.
    business = await session.get(Business, order.business_id)
    ask = business is not None and business.receipt_mode == "ask"
    sold = _just_sold(session, order, created, customer) if created is not None else None
    brand_new = sold is not None and order.cart is None       # an open bill has a cart, and may have paper already
    papers = [] if ask else [_receipt_paper(order, await render_receipt(session, order, sold))]
    # An open bill (bill-1): every item already went out on its batch's
    # slips, the last of them just before payment. Only the receipt is new.
    for station in () if (order.cart or {}).get("batches") else ("bar", "kitchen"):
        doc = await render_ticket(session, order, station, sold=sold)
        if doc is not None:
            papers.append({"printer": STATION_PRINTER[station], "kind": TICKET_KIND[station], "document": doc,
                           "key": f"{order.id}:{TICKET_KIND[station]}"})
    return await _add_jobs(session, order, papers, staff_id=staff_id, brand_new=brand_new)


async def enqueue_receipt(session: AsyncSession, order: Order, *, staff_id: uuid.UUID | None = None) -> PrintJob:
    """The customer's receipt, once per financial order whoever asks twice."""
    return await _add_job(session, order, **_receipt_paper(order, await render_receipt(session, order)), staff_id=staff_id)


async def on_order_reversed(session: AsyncSession, order: Order, *, staff_id: uuid.UUID | None = None) -> list[PrintJob]:
    """A paid order was voided or refunded. For each station slip: withdraw it
    if nothing has taken it yet; otherwise send a BATAL notice to that printer,
    because paper may already be on the pass."""
    if (order.cart or {}).get("batches"):
        # An open bill has one slip per send and station: cancel item by item.
        return await cancel_cart_lines(
            session, order,
            [(l, Decimal(l["quantity"])) for l in order.cart.get("lines", []) + order.cart.get("free", []) if l.get("sent_batch")], [],
            key="reversed", staff_id=staff_id,
        )
    notices: list[PrintJob] = []
    slips = {j.kind: j for j in (await session.execute(
        select(PrintJob).where(PrintJob.order_id == order.id, PrintJob.kind.in_(TICKET_KIND.values()), PrintJob.copy == "original")
    )).scalars()}
    for station in ("bar", "kitchen"):
        original = slips.get(TICKET_KIND[station])
        if original is None:
            continue
        withdrawn = await session.execute(
            update(PrintJob).where(PrintJob.id == original.id, PrintJob.status == "pending")
            .values(status="cancelled", updated_at=func.now()).execution_options(synchronize_session=False)
        )
        if withdrawn.rowcount == 1:
            await session.refresh(original)
            continue
        doc = await render_ticket(session, order, station, cancel=True)
        if doc is not None:
            notices.append(await _add_job(session, order, printer=STATION_PRINTER[station], kind=CANCEL_KIND[station],
                                          document=doc, key=f"{order.id}:{CANCEL_KIND[station]}", staff_id=staff_id))
    return notices


def is_held(job: PrintJob, now: datetime | None = None) -> bool:
    """Waiting so long that it must not print as fresh work without a person's say."""
    moment = now or datetime.now(timezone.utc)
    return job.status == "pending" and job.released_at is None and job.created_at is not None \
        and moment - job.created_at >= HOLD_AFTER


def display_status(job: PrintJob, now: datetime | None = None) -> str:
    """What the screen may honestly say: pending · held · sending · uncertain ·
    delivered · printed · failed · cancelled.

    *delivered*: a device handed the bytes to the printer but could not ask it
    whether it finished (prt-8). *printed*: the printer confirmed it processed
    the job through the cut, or a person holds the paper, or an older device
    said so without evidence."""
    moment = now or datetime.now(timezone.utc)
    if job.status == "claimed":
        if job.uncertain_at is not None:
            return "uncertain"
        return "uncertain" if job.claimed_at is None or moment - job.claimed_at >= UNCERTAIN_AFTER else "sending"
    if is_held(job, moment):
        return "held"
    if job.status == "printed" and job.evidence == "bytes_delivered" and job.confirmed_by is None:
        return "delivered"
    return job.status


# Jobs written in one transaction share its `now()`, so within a moment the
# paper comes out in this order: the customer's copy first, then the slips
# (Bar before Dapur, so lists read the same way every time), then notices.
PAPER_ORDER = case(
    {"receipt": 0, "nota": 0, "bar_ticket": 1, "kitchen_ticket": 2, "bar_cancel": 3, "kitchen_cancel": 4},
    value=PrintJob.kind, else_=5,
)


async def claim_next(session: AsyncSession, *, printer: str, device: str, now: datetime | None = None) -> PrintJob | None:
    """A printer device asks for work. Oldest pending job for that printer, taken
    with `for update skip locked` so two devices never take the same job."""
    moment = now or datetime.now(timezone.utc)
    job = (await session.execute(
        select(PrintJob).where(
            PrintJob.printer == printer, PrintJob.status == "pending",
            or_(PrintJob.released_at.is_not(None), PrintJob.created_at > moment - HOLD_AFTER),
        )
        .order_by(PrintJob.created_at, PAPER_ORDER, PrintJob.id).limit(1).with_for_update(skip_locked=True)
    )).scalar_one_or_none()
    if job is None:
        return None
    job.status, job.claimed_at, job.claimed_by = "claimed", moment, device[:60]
    job.attempts = (job.attempts or 0) + 1
    job.error, job.uncertain_at, job.evidence = None, None, None
    job.updated_at = moment
    await session.flush()
    return job


async def _job(session: AsyncSession, job_id: uuid.UUID, lock: bool = True) -> PrintJob:
    stmt = select(PrintJob).where(PrintJob.id == job_id)
    job = (await session.execute(stmt.with_for_update() if lock else stmt)).scalar_one_or_none()
    if job is None:
        raise PrintInvalid("not_found")
    return job


def _holds(job: PrintJob, device: str, attempt: int | None) -> bool:
    """Is this answer about the claim the job is on now? The device must be the
    one that took it, and the attempt (every claim adds one) must be this one:
    a late answer about an earlier try, even from the same device after it took
    the job again, is not about this one. An answer that names no attempt (the
    prt-4 form) is only unambiguous while the job has been taken once."""
    if job.claimed_by != device[:60]:
        return False
    return attempt == job.attempts if attempt is not None else (job.attempts or 0) <= 1


async def report_result(session: AsyncSession, *, job_id: uuid.UUID, ok: bool | None = None, device: str,
                        error: str | None = None, attempt: int | None = None, outcome: str | None = None,
                        evidence: str | None = None, now: datetime | None = None) -> PrintJob:
    """The device says what happened: printed, failed, or *uncertain* (paper
    may or may not exist; the job stays taken and the till offers a marked
    reprint). Only the device holding the job, about its current attempt, can
    answer, and an answer arriving twice is the same answer."""
    moment = now or datetime.now(timezone.utc)
    outcome = outcome or ("printed" if ok else "failed")
    job = await _job(session, job_id)
    if not _holds(job, device, attempt):
        raise PrintInvalid("stale", job.status)
    if outcome == "uncertain":
        if job.status != "claimed":
            raise PrintInvalid("state", job.status)
        if job.uncertain_at is None:
            job.uncertain_at, job.error = moment, (error or "printer tidak memastikan slip tercetak")[:300]
            job.updated_at = moment
            await session.flush()
        return job
    target = "printed" if outcome == "printed" else "failed"
    if job.status == target:
        return job
    if job.status != "claimed":
        raise PrintInvalid("state", job.status)
    if target == "printed":
        job.status, job.printed_at, job.error, job.evidence = "printed", moment, None, evidence
    else:
        job.status, job.failed_at, job.error = "failed", moment, (error or "printer melaporkan gagal")[:300]
    job.updated_at = moment
    await session.flush()
    return job


async def release(session: AsyncSession, *, job_id: uuid.UUID, device: str, attempt: int, error: str | None = None,
                  now: datetime | None = None) -> PrintJob:
    """The device took the job and sent **nothing** to the printer (unreachable,
    out of paper, cover open before it started). No paper can exist, so the
    job goes back in the queue unmarked, with the reason for the till to show.
    A device that may have sent bytes reports *uncertain* instead."""
    moment = now or datetime.now(timezone.utc)
    job = await _job(session, job_id)
    if job.status == "pending" and job.claimed_by is None:
        return job                                    # already released: same answer twice
    if not _holds(job, device, attempt):
        raise PrintInvalid("stale", job.status)
    if job.status != "claimed" or job.uncertain_at is not None:
        raise PrintInvalid("state", job.status)
    job.status, job.claimed_at, job.claimed_by = "pending", None, None
    job.error = (error or "belum terkirim ke printer")[:300]
    job.updated_at = moment
    await session.flush()
    return job


async def held_by(session: AsyncSession, *, printer: str, device: str) -> list[PrintJob]:
    """Jobs this device has taken and not answered for, so a restarted bridge
    can release the ones it never sent. Jobs it already called uncertain are
    not offered back: they may be on paper."""
    return list((await session.execute(
        select(PrintJob).where(PrintJob.printer == printer, PrintJob.status == "claimed",
                               PrintJob.claimed_by == device[:60], PrintJob.uncertain_at.is_(None))
        .order_by(PrintJob.claimed_at)
    )).scalars().all())


async def let_through(session: AsyncSession, *, job_id: uuid.UUID, staff_id: uuid.UUID | None,
                      now: datetime | None = None) -> PrintJob:
    """A person lets a held job print. It keeps its identity (so a later
    cancellation still finds it) and prints marked TERLAMBAT."""
    moment = now or datetime.now(timezone.utc)
    job = await _job(session, job_id)
    if job.status != "pending":
        raise PrintInvalid("state", job.status)
    if job.released_at is None:
        job.released_at, job.released_by, job.updated_at = moment, staff_id, moment
        await session.flush()
    return job


async def withdraw(session: AsyncSession, *, job_id: uuid.UUID, staff_id: uuid.UUID | None,
                   now: datetime | None = None) -> PrintJob:
    """A person decides a held or failed job is not needed any more. Neither can
    be on paper (held: nothing took it; failed: the device said nothing came
    out), so it is withdrawn like an untouched slip. Nothing is deleted."""
    moment = now or datetime.now(timezone.utc)
    job = await _job(session, job_id)
    if job.status == "cancelled" and job.withdrawn_by is not None:
        return job
    if not (job.status == "failed" or is_held(job, moment)):
        raise PrintInvalid("state", job.status)
    job.status, job.withdrawn_by, job.updated_at = "cancelled", staff_id, moment
    await session.flush()
    return job


async def device_document(session: AsyncSession, job: PrintJob) -> dict:
    """The document as a device should print it now. A job a person let through
    after it was held says so on paper, with when it was made, so nobody at the
    pass mistakes a late slip for a new order. The stored document is untouched."""
    doc = job.document
    if job.released_at is None:
        return doc
    business = await session.get(Business, job.business_id)
    en = _lang_of(business) == "en"
    made = await _local(session, job.business_id, job.created_at)
    let = await _local(session, job.business_id, job.released_at)
    staff = await session.get(Staff, job.released_by) if job.released_by else None
    blocks = list(doc.get("blocks", []))
    insert_at = 1 if blocks and blocks[0].get("t") == "title" else 0
    if en:
        stamp_text = f"Created {made.strftime('%d/%m %H:%M')} · printed {let.strftime('%H:%M')}{' · ' + staff.name if staff else ''}"
    else:
        stamp_text = f"Dibuat {made.strftime('%d/%m %H.%M')} · dicetak {let.strftime('%H.%M')}{' · ' + staff.name if staff else ''}"
    blocks[insert_at:insert_at] = [
        {"t": "label", "text": "LATE" if en else "TERLAMBAT"},
        {"t": "text", "text": stamp_text, "align": "center"},
    ]
    return {**doc, "blocks": blocks, "late": True}


DEVICE_STATES = ("ready", "reachable", "paper_low", "paper_out", "cover_open", "offline", "error", "unknown")


async def record_heartbeat(session: AsyncSession, *, business_id: uuid.UUID, printer: str, device: str, state: str,
                           detail: str | None, version: str | None, test_result: str | None = None,
                           test_detail: str | None = None) -> PrintDevice | None:
    """What a bridge worker last saw. It also carries the answer to a test
    ticket the owner asked for, which is the only way that answer comes back."""
    from sqlalchemy.dialects.postgresql import insert

    values = {"business_id": business_id, "printer": printer, "device": device[:60], "state": state,
              "detail": detail, "version": version}
    update = {"state": state, "detail": detail, "version": version, "last_seen_at": func.now()}
    if test_result is not None:
        if test_result not in TEST_RESULTS:
            raise PrintInvalid("state", test_result)
        values |= {"test_result": test_result, "test_detail": test_detail, "test_result_at": func.now()}
        update |= {"test_result": test_result, "test_detail": test_detail, "test_result_at": func.now()}
    stmt = insert(PrintDevice).values(**values)
    await session.execute(stmt.on_conflict_do_update(
        index_elements=[PrintDevice.business_id, PrintDevice.printer, PrintDevice.device], set_=update,
    ))
    await session.flush()
    return await device_for(session, printer=printer, device=device)


TEST_RESULTS = ("printed", "delivered", "uncertain", "failed")
# A test ticket asked for and not picked up within this long is stale: the
# bridge was not running, and the owner should be told that rather than left
# waiting for paper that comes out an hour later.
TEST_EXPIRES_AFTER = timedelta(minutes=10)


async def request_test(session: AsyncSession, *, business_id: uuid.UUID, printer: str,
                       now: datetime | None = None) -> list[PrintDevice]:
    """The owner asks one printer for a test ticket. It goes to whichever
    bridge workers are reporting for that printer; with none, there is nobody
    to print it and the caller says so."""
    moment = now or datetime.now(timezone.utc)
    rows = [d for d in await devices(session) if d.printer == printer]
    for row in rows:
        row.test_requested_at, row.test_result, row.test_detail, row.test_result_at = moment, None, None, None
    await session.flush()
    return rows


def test_pending(device: PrintDevice | None, now: datetime | None = None) -> bool:
    """Is this device being asked for a test ticket right now?"""
    if device is None or device.test_requested_at is None or device.test_result_at is not None:
        return False
    return (now or datetime.now(timezone.utc)) - device.test_requested_at < TEST_EXPIRES_AFTER


def test_state(device: PrintDevice, now: datetime | None = None) -> str | None:
    """waiting · printed · delivered · uncertain · failed · not_picked_up · None."""
    if device.test_requested_at is None:
        return None
    if device.test_result is not None:
        return device.test_result
    return "waiting" if test_pending(device, now) else "not_picked_up"


async def device_for(session: AsyncSession, *, printer: str, device: str) -> PrintDevice | None:
    return (await session.execute(
        select(PrintDevice).where(PrintDevice.printer == printer, PrintDevice.device == device[:60])
    )).scalar_one_or_none()


async def devices(session: AsyncSession) -> list[PrintDevice]:
    """Bridges heard from in the last week (an old install's row stays in the
    table; it just stops being shown)."""
    since = datetime.now(timezone.utc) - timedelta(days=7)
    return list((await session.execute(
        select(PrintDevice).where(PrintDevice.last_seen_at >= since)
        .order_by(PrintDevice.printer, PrintDevice.last_seen_at.desc())
    )).scalars().all())


async def retry(session: AsyncSession, *, job_id: uuid.UUID, staff_id: uuid.UUID | None = None,
                now: datetime | None = None) -> PrintJob:
    """Put a job the printer said it could not print back in the queue. Only a
    *failed* job: an uncertain one may be on paper, so it takes a marked reprint
    or a person's confirmation instead. A person retrying an old job has
    decided it should still print, so it is let through (marked TERLAMBAT)
    rather than held again."""
    moment = now or datetime.now(timezone.utc)
    job = await _job(session, job_id)
    if job.status == "pending":
        return job
    if job.status != "failed":
        raise PrintInvalid("state", job.status)
    job.status, job.claimed_at, job.claimed_by, job.updated_at = "pending", None, None, moment
    if job.released_at is None and job.created_at is not None and moment - job.created_at >= HOLD_AFTER:
        job.released_at, job.released_by = moment, staff_id
    await session.flush()
    return job


async def reprint(session: AsyncSession, *, job_id: uuid.UUID, staff_id: uuid.UUID | None) -> PrintJob:
    """A new job carrying the same document, labelled CETAK ULANG on paper so
    nobody at the pass mistakes it for new work."""
    from app.services.bills import lock_order

    # The order first, and only then the slips, as a table that moves takes them:
    # one of the two waits for the other, so this never repeats the old table.
    source = await _job(session, job_id, lock=False)
    order = await lock_order(session, await session.get(Order, source.order_id))
    original_id = source.reprint_of or source.id
    original = await _job(session, original_id)
    n = (await session.execute(select(func.count(PrintJob.id)).where(PrintJob.reprint_of == original_id))).scalar_one() + 1
    staff = await session.get(Staff, staff_id) if staff_id else None
    business = await session.get(Business, original.business_id)
    en = _lang_of(business) == "en"
    stamp = await _local(session, original.business_id, datetime.now(timezone.utc))
    doc = dict(_with_table_now(original.document, order))
    blocks = list(doc.get("blocks", []))
    insert_at = 1 if blocks and blocks[0].get("t") == "title" else 0
    if en:
        stamp_text = f"Reprint #{n} · {stamp.strftime('%H:%M')}{' · ' + staff.name if staff else ''}"
    else:
        stamp_text = f"Cetak ulang ke-{n} · {stamp.strftime('%H.%M')}{' · ' + staff.name if staff else ''}"
    blocks[insert_at:insert_at] = [
        {"t": "label", "text": "REPRINT" if en else "CETAK ULANG"},
        {"t": "text", "text": stamp_text, "align": "center"},
    ]
    doc["blocks"], doc["reprint"] = blocks, n
    return await _add_job(session, order, printer=original.printer, kind=original.kind, document=doc,
                          key=f"{original_id}:reprint:{n}", staff_id=staff_id, copy="reprint", reprint_of=original_id)


# ── A table that moves ──────────────────────────────────────────────────────


def is_move(job: PrintJob) -> bool:
    return (job.document or {}).get("kind") in MOVE_KINDS


def _with_table_now(doc: dict, order: Order) -> dict:
    """A slip that is still to be printed, with the table the order is at now. A
    PINDAH MEJA slip keeps the move it tells and says where the guests are since."""
    blocks = [b for b in doc["blocks"] if not b.get("now")]
    at = next((i for i, b in enumerate(blocks) if b.get("t") == "banner"), None)
    if at is None:
        return doc
    head = blocks[at]["text"]
    lang = "en" if head.startswith(("TABLE ", "ORDER ", "NO TABLE")) else "id"
    if doc.get("kind") in MOVE_KINDS:
        place = _paper_block({"t": "line", "text": _table_name(order.table_label, lang) or _NO_TABLE[lang]})["text"]
        if place != head:
            blocks.insert(at + 1, {"t": "line", "text": f"{'Now' if lang == 'en' else 'Sekarang'}: {place}", "style": "bold",
                                   "size": "large", "now": True})
        return {**doc, "blocks": blocks}
    # The order number stands under the table, except on a slip that had none.
    numbered = blocks[at + 1:at + 2] and blocks[at + 1].get("text") in (_number(order), _number(order, "en"))
    return {**doc, "blocks": blocks[:at] + [_paper_block(b) for b in _who_blocks(order, lang=lang)] + blocks[at + (2 if numbered else 1):]}


_NO_TABLE = {"id": "TANPA MEJA", "en": "NO TABLE"}


async def table_moved(session: AsyncSession, order: Order, was: str | None, *, staff_id: uuid.UUID | None = None) -> list[PrintJob]:
    """An unpaid order changed table, in this transaction. The kitchen has only
    paper, so every station that may have a slip of this order on paper (printed,
    or taken and not answered for) prints where it went. What is still waiting,
    failed, or comes back unprinted carries the new table by itself. A station whose
    items were all cancelled has nothing to carry there and is left alone.

    Keyed on the cart's revision: one slip per saved move, whoever repeats it."""
    from app.services.bills import table_key

    if table_key(was) == table_key(order.table_label):
        return []
    # Locked, so a bridge asking for work right now takes a slip either before
    # this (then it counts as paper) or after it, with the new table.
    jobs = (await session.execute(
        select(PrintJob).where(PrintJob.order_id == order.id).order_by(PrintJob.id)
        .with_for_update().execution_options(populate_existing=True)
    )).scalars().all()
    for job in jobs:
        if job.status in ("pending", "claimed", "failed"):
            job.document = _with_table_now(job.document, order)
    business = await session.get(Business, order.business_id)
    lang = _lang_of(business)
    en = lang == "en"
    when = await _local(session, order.business_id, datetime.now(timezone.utc))
    told: list[PrintJob] = []
    cart = order.cart or {}
    makes = {cart_station(l) for l in cart.get("lines", []) if l.get("sent_batch")}
    # Only by its cancelled items: an item given to another station since is still made here.
    done = {cart_station(v) for v in cart.get("voids", [])} - makes
    for station, printer in STATION_PRINTER.items():
        # The table's bill does not count: the till beside that printer already shows the new table.
        on_paper = [j for j in jobs if j.printer == printer and j.kind != "nota" and j.status in ("claimed", "printed")]
        if not on_paper or station in done:
            continue
        title = (STATION_TITLE_EN if en else STATION_TITLE)[station]
        doc = {"v": 1, "kind": f"{station}_move", "station": station, "blocks": [
            {"t": "title", "text": title},
            {"t": "label", "text": "TABLE MOVED" if en else "PINDAH MEJA"},
            {"t": "line", "text": _table_name(was, lang) or _NO_TABLE[lang], "style": "bold", "size": "large"},
            {"t": "line", "text": "moved to" if en else "pindah ke"},
            {"t": "banner", "text": _table_name(order.table_label, lang) or _NO_TABLE[lang]},
            {"t": "line", "text": _number(order, lang), "style": "bold", "size": "large"},
            {"t": "kv", "left": (SERVICE_LABEL_EN if en else SERVICE_LABEL).get(order.order_type, order.order_type),
             "right": when.strftime("%H:%M" if en else "%H.%M")},
            {"t": "kv", "left": f"Ref {ticket_ref(order, station, 0)}", "right": when.strftime("%d/%m")},
            {"t": "rule"},
            {"t": "text", "text": "The order itself is unchanged." if en else "Isi pesanannya tetap sama.", "style": "bold"},
        ]}
        job = await _add_job(session, order, printer=printer, kind=TICKET_KIND[station], document=doc,
                             key=f"{order.id}:move:{(order.cart or {}).get('rev', 0)}:{TICKET_KIND[station]}", staff_id=staff_id)
        # Before an extra round sent with the same tap: both would carry the same time.
        job.created_at -= timedelta(microseconds=1)
        told.append(job)
    await session.flush()
    return told


async def confirm_printed(session: AsyncSession, *, job_id: uuid.UUID, staff_id: uuid.UUID | None,
                          now: datetime | None = None) -> PrintJob:
    """A person holding the paper says it is there. Recorded as theirs: this is
    the only way a browser-printed job becomes *printed*."""
    job = await _job(session, job_id)
    if job.status == "printed":
        return job
    if job.status == "cancelled":
        raise PrintInvalid("state", job.status)
    moment = now or datetime.now(timezone.utc)
    job.status, job.printed_at, job.confirmed_by, job.updated_at = "printed", moment, staff_id, moment
    await session.flush()
    return job


async def jobs_for_orders(session: AsyncSession, order_ids: list[uuid.UUID]) -> dict[uuid.UUID, list[PrintJob]]:
    if not order_ids:
        return {}
    rows = (await session.execute(
        select(PrintJob).where(PrintJob.order_id.in_(order_ids)).order_by(PrintJob.created_at, PAPER_ORDER, PrintJob.id)
    )).scalars().all()
    out: dict[uuid.UUID, list[PrintJob]] = {}
    for j in rows:
        out.setdefault(j.order_id, []).append(j)
    return out


# ── Open bills: sends and cancelled sent items (bill-1) ──────────────────────


def cart_station(line: dict) -> str | None:
    """Where a cart line is made: bar, kitchen, or None (nothing to make). An
    item nobody assigned goes to the front, flagged, like a paid order's."""
    st = line.get("prep_station")
    if st is None:
        return "bar"
    return None if st == "none" else st


def _cart_view(line: dict, quantity: Decimal | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        quantity=Decimal(line["quantity"]) if quantity is None else quantity, item_name=line["item_name"], name=line["item_name"],
        size=line.get("variant_name"), modifiers=list(line.get("modifier_names", [])), notes=line.get("notes"),
        unassigned=line.get("prep_station") is None,
    )


async def render_nota(session: AsyncSession, order: Order, lines: list[dict], *, batch: int, when: datetime,
                      staff_name: str | None) -> dict:
    """What the staff put on the table after a send: the new items with their
    prices and the bill so far. Not a receipt: nothing has been paid.

    till-14 (owner's feedback): laid out like the receipt — the café's top,
    the table and number between double rules, the details as label and
    value, each item named with "qty x @price", what this send adds, the
    bill's subtotal and tax, TOTAL SEMENTARA between double rules, then
    BELUM DIBAYAR."""
    from app.services.business_profile import tax_line_label
    from app.services.pricing import pricing_config

    business = await session.get(Business, order.business_id)
    lang = _lang_of(business)
    en = lang == "en"
    config = await pricing_config(session, order.business_id)
    service_labels = SERVICE_LABEL_EN if en else SERVICE_LABEL
    blocks: list[dict] = brand_blocks(business)   # till-12: the same top as the receipt
    blocks.append({"t": "rule", "style": "double"})
    if batch:
        blocks.append({"t": "label", "text": "ADD-ON" if en else "TAMBAHAN"})
    blocks += heading_blocks(order, batch, lang=lang)
    blocks.append({"t": "rule", "style": "double"})
    blocks.append({"t": "kv", "left": "Date" if en else "Tanggal", "right": when.strftime("%d/%m/%Y %H:%M" if en else "%d/%m/%Y %H.%M")})
    blocks.append({"t": "kv", "left": "Type" if en else "Jenis", "right": service_labels.get(order.order_type, order.order_type)})
    if staff_name:
        blocks.append({"t": "kv", "left": "Cashier" if en else "Kasir", "right": staff_name})
    blocks.append({"t": "kv", "left": "Bill" if en else "Nota", "right": ticket_ref(order, "nota", batch)})
    blocks.append({"t": "rule"})
    count = Decimal(0)
    for l, amount in zip(lines, _whole_rows(l["line_total"] for l in lines)):
        names = list(l.get("modifier_names", []))
        prices = list(l.get("modifier_prices", []) or ["0"] * len(names))
        count += Decimal(l["quantity"])
        block = {
            "t": "item_priced", "qty": _qty(l["quantity"]), "name": l["item_name"], "size": l.get("variant_name"),
            "modifiers": [n + (f" +{_rp(p, lang=lang)}" if Decimal(p) else "") for n, p in zip(names, prices)],
            "notes": l.get("notes"), "amount": _num(amount, lang=lang),
        }
        if l.get("unit_price") is not None:
            block["unit_price"] = _num(l["unit_price"], lang=lang)
        else:   # an older cart line without its unit price keeps the one-line form, with Rp
            block["amount"] = _rp(amount, lang=lang)
        blocks.append(block)
    blocks.append({"t": "rule"})
    blocks.append({"t": "kv", "left": "Items" if en else "Total item", "right": _qty(count)})
    sends = sum((Decimal(l["line_total"]) for l in lines), Decimal(0))
    this_send = _rp(sends, lang=lang)
    charges = charge_blocks(order, tax_line_label(config.tax_label, config.tax_rate, config.tax_inclusive, lang=lang), lang=lang)
    # "Pesanan ini" says what this send adds; on a first send it would only
    # repeat a Subtotal line of the same amount, so it is left out then.
    # An add-on says what stood on the bill before it: the paper explains its whole Subtotal.
    if batch and Decimal(order.subtotal) != sends:
        blocks.append({"t": "kv", "left": "Earlier rounds" if en else "Pesanan sebelumnya", "right": _rp(_whole(order.subtotal) - _whole(sends), lang=lang)})
    if batch or not any(b["left"] == "Subtotal" and b["right"] == this_send for b in charges):
        blocks.append({"t": "kv", "left": "This round" if en else "Pesanan ini", "right": this_send})
    blocks += charges
    blocks += [
        {"t": "rule", "style": "double"},
        {"t": "total", "left": "RUNNING TOTAL" if en else "TOTAL SEMENTARA", "right": _rp(order.total, lang=lang)},
        {"t": "rule", "style": "double"},
        {"t": "label", "text": "UNPAID" if en else "BELUM DIBAYAR"},
        {"t": "text", "text": "Pay at the counter before leaving." if en else "Bayar di kasir sebelum pulang.", "align": "center"},
        {"t": "text", "text": "Thank you!" if en else "Terima kasih!", "align": "center", "style": "bold"},
    ]
    return {"v": 1, "kind": "nota", "blocks": blocks}


def send_key(order: Order, n: int, kind: str) -> str:
    return f"{order.id}:send:{n}:{kind}"


async def enqueue_for_send(session: AsyncSession, order: Order, *, n: int, lines: list[dict], staff_id: uuid.UUID | None,
                           nota: bool = True) -> list[PrintJob]:
    """Batch `n` of an open bill went out: one slip per station that has items
    in it, and the table's nota. Keyed on the batch, so a retry adds nothing."""
    batch = n - 1
    business = await session.get(Business, order.business_id)
    lang = _lang_of(business)
    when = await _local(session, order.business_id, datetime.now(timezone.utc))
    papers: list[dict] = []
    if nota:
        staff = await session.get(Staff, staff_id) if staff_id else None
        doc = await render_nota(session, order, lines, batch=batch, when=when, staff_name=staff.name if staff else None)
        papers.append({"printer": "front", "kind": "nota", "document": doc, "key": send_key(order, n, "nota")})
    for station in ("bar", "kitchen"):
        mine = [_cart_view(l) for l in lines if cart_station(l) == station]
        if mine:
            papers.append({"printer": STATION_PRINTER[station], "kind": TICKET_KIND[station],
                           "document": _slip(order, station, mine, when=when, batch=batch, lang=lang),
                           "key": send_key(order, n, TICKET_KIND[station])})
    return await _add_jobs(session, order, papers, staff_id=staff_id)


async def cancel_cart_lines(session: AsyncSession, order: Order, removed: list[tuple[dict, Decimal]], remaining: list[dict], *,
                            key: str, staff_id: uuid.UUID | None, reason: str | None = None) -> list[PrintJob]:
    """Sent items that will not be made. Per station and batch: a slip nothing
    has taken, with nothing left on it, is withdrawn; otherwise the station
    gets one BATAL notice naming exactly the cancelled items and quantities."""
    notices: list[PrintJob] = []
    business = await session.get(Business, order.business_id)
    lang = _lang_of(business)
    en = lang == "en"
    when = await _local(session, order.business_id, datetime.now(timezone.utc))
    for station in ("bar", "kitchen"):
        by_batch: dict[int, list[tuple[dict, Decimal]]] = {}
        for line, qty in removed:
            if line.get("sent_batch") and cart_station(line) == station:
                by_batch.setdefault(int(line["sent_batch"]), []).append((line, qty))
        tell: list[SimpleNamespace] = []
        for n, items in sorted(by_batch.items()):
            slip = (await session.execute(
                select(PrintJob).where(PrintJob.dedupe_key == send_key(order, n, TICKET_KIND[station]))
            )).scalar_one_or_none()
            if slip is None:
                continue          # nothing was ever owed to paper for this batch
            still_on_it = any(r.get("sent_batch") == n and cart_station(r) == station for r in remaining)
            if not still_on_it:
                withdrawn = await session.execute(
                    update(PrintJob).where(PrintJob.id == slip.id, PrintJob.status == "pending")
                    .values(status="cancelled", updated_at=func.now()).execution_options(synchronize_session=False)
                )
                if withdrawn.rowcount == 1:
                    await session.refresh(slip)
                    continue
            tell += [_cart_view(line, qty) for line, qty in items]
        if tell:
            cancel_msg = (
                "Items above were cancelled after the slip was printed. Check with the cashier."
                if en else "Item di atas dibatalkan setelah slip dicetak. Konfirmasi ke kasir."
            )
            doc = _slip(order, station, tell, when=when, batch=0, cancel=True, reason=reason,
                        cancel_text=cancel_msg, lang=lang)
            notices.append(await _add_job(session, order, printer=STATION_PRINTER[station], kind=CANCEL_KIND[station],
                                          document=doc, key=f"{order.id}:{key}:{CANCEL_KIND[station]}", staff_id=staff_id))
    return notices
