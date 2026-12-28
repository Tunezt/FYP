"""POS kiosk endpoints.

Three access levels, escalating:
1. pairing token (in the kiosk URL) → may list staff names + attempt PIN login
2. PIN login → short-lived scope="pos" JWT for one staff member
3. pos JWT → item list + sale recording. Nothing else — owner analytics,
   staff management, and WhatsApp flows all require scope="owner".
"""
import asyncio
import hashlib
import hmac
import time
from dataclasses import replace
from datetime import datetime, timezone
from decimal import Decimal
import uuid

import jwt as pyjwt
from fastapi import APIRouter, Header, HTTPException, Path, Query, Response
from sqlalchemy import select, update

from app.core.db import tenant_session
from app.ai.periods import period_range
from app.services import pin_guard
from app.services import free_items
from app.services.at_hand import at_hand, held_in
from app.services.billing import price_moment, tax_terms
from app.services.free_items import take_turn
from app.core.deps import PosCtx
from app.core.once import REF_PATTERN, OnceRoute, SaveEndOut, end_order_ref, end_ref, not_remembered, order_ref_ended, said_again, sets, too_late
from app.schemas.pos import CashMovementIn, CashMovementOut, PosConfigOut, PosSupplierOut, ShiftCloseIn, ShiftOpenIn, ShiftOut
from app.schemas.pos import ReceiptChoiceIn, ReceiptChoiceOut
from app.schemas.menu import (
    ActiveOrderOut, DraftIn, LineCancelIn, OpenOrderUpdateIn, PosTicketOut, RepriceIn, SendIn, TicketCancelIn, TicketSettleIn,
)
from app.schemas.pos import KitchenBoardOut, KitchenLineIn, KitchenLineOut, KitchenStateIn, KitchenTicketOut
from app.core.security import create_token, decode_token, pin_mark, verify_pin
from app.models import Business, Customer, Item, ItemVariant, Modifier, ModifierGroup, Order, RequestLog, Staff
from app.schemas.pos import (
    ItemOut,
    OrderIn,
    OrderLineOut,
    OrderOut,
    OrderSummaryOut,
    OrdersPage,
    SubmissionOut,
    PosCustomerIn,
    PosCustomerOut,
    PosLoyaltyOut,
    QuoteIn,
    QuoteLineOut,
    QuoteOut,
    FreeItemOut,
    QuotePromoOut,
    PaymentOut,
    LineModifierOut,
    PosBusinessOut,
    PosModifierGroupOut,
    PosModifierOut,
    TillVariantOut,
    ReceiptLineOut,
    ReceiptOut,
    PosLoginIn,
    PosLoginOut,
    PosStaffOut,
    RefundIn,
    ReversalIn,
    ReversalLineOut,
    ReversalOut,
    SaleIn,
    SaleOut,
)
from app.services.orders import (
    ChoiceMissing,
    ParentOrderInvalid,
    DiscountNeedsManager,
    require_explicit_choices,
    ManagerPinThrottled,
    list_orders,
    order_number,
    ManagerPinRejected,
    ModifierSelectionInvalid,
    OrderLineSpec,
    OrderNotFound,
    OrderTypeInvalid,
    OrderNotReversible,
    PaymentMismatch,
    PaymentSpec,
    RecipeUnitMismatch,
    Reversal,
    VariantNotFound,
    create_order,
    load_receipt,
    refund_order,
    void_order,
)
from app.services.customers import CustomerInvalid
from app.services.vouchers import VoucherInvalid
from app.services.points import InsufficientPoints, PointsInvalid
from app.services.pricing import PricingInvalid
from app.services.sales import InsufficientStock, ItemNotFound, record_sale
from app.services.service_numbers import service_label
from app.services.velocity import check_low_stock_for_item

router = APIRouter(prefix="/pos", tags=["pos"], route_class=OnceRoute)


STALE_PAIRING = "Perangkat ini sudah tidak dipasangkan — minta tautan kasir baru ke pemilik ya"


def _pairing_claims(pairing_token: str) -> tuple[uuid.UUID, int]:
    """(business_id, generation). The generation is checked against the business
    row by `_live_business` — a signed token is not enough on its own once the
    owner has re-paired (M15-T8)."""
    try:
        claims = decode_token(pairing_token)
    except pyjwt.PyJWTError:
        raise HTTPException(
            status_code=401, detail="Tautan kasir tidak berlaku — minta tautan baru ke pemilik ya"
        )
    if claims.get("scope") != "pos-pairing":
        raise HTTPException(status_code=401, detail="Tautan kasir tidak dikenali")
    return uuid.UUID(claims["business_id"]), int(claims.get("gen", 1))


async def _live_business(session, business_id: uuid.UUID, generation: int) -> Business:
    business = await session.get(Business, business_id)
    if business is None:
        raise HTTPException(status_code=404, detail="Usaha tidak ditemukan")
    if int(business.pairing_generation) != generation:
        raise HTTPException(status_code=401, detail=STALE_PAIRING)
    return business


# kasir-1 — the till on one tablet only. Off unless the owner has switched it
# on (`businesses.till_device_lock`). Each browser that opens the till makes a
# random key for itself once and sends it in this header; the café keeps only
# its SHA-256. This is a web page, not hardware: it stops a cashier opening the
# till on their own phone with the link and a PIN, which is the point. It does
# not stop someone who can copy the tablet's browser storage.
DEVICE_HEADER = "X-Till-Device"
WRONG_DEVICE = "Kasir ini hanya bisa dibuka di tablet toko — hubungi pemilik kalau tabletnya diganti"
NO_DEVICE_KEY = "Perangkat ini belum bisa dikenali — buka kasir lewat alamat /kasir di tablet toko ya"


def _device_hash(key: str | None) -> str | None:
    key = (key or "").strip()
    if not (16 <= len(key) <= 128):
        return None
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def _refuse_other_device(business: Business, key: str | None) -> None:
    """Nothing to check while the switch is off or no tablet is bound yet."""
    if not business.till_device_lock or business.till_device_hash is None:
        return
    given = _device_hash(key)
    if given is None or not hmac.compare_digest(given, business.till_device_hash):
        raise HTTPException(status_code=403, detail=WRONG_DEVICE)


async def _bind_first_device(session, business: Business, key: str | None) -> None:
    """With the switch on and nothing bound, the device that has just proved a
    PIN becomes the till. One conditional UPDATE, so two devices racing cannot
    both win: the loser is told it is the wrong device."""
    if not business.till_device_lock or business.till_device_hash is not None:
        return
    given = _device_hash(key)
    if given is None:
        raise HTTPException(status_code=403, detail=NO_DEVICE_KEY)
    won = (await session.execute(
        update(Business)
        .where(Business.id == business.id, Business.till_device_hash.is_(None))
        .values(till_device_hash=given, till_device_bound_at=datetime.now(timezone.utc))
        .returning(Business.id)
    )).scalar_one_or_none()
    if won is None:
        await session.refresh(business)
        _refuse_other_device(business, key)


@router.get("/business/{pairing_token}", response_model=PosBusinessOut)
async def pos_business(pairing_token: str, x_till_device: str | None = Header(default=None)):
    """Kiosk boot: business name + active staff names for the 'who are you' screen."""
    business_id, generation = _pairing_claims(pairing_token)
    async with tenant_session(business_id) as session:
        business = await _live_business(session, business_id, generation)
        _refuse_other_device(business, x_till_device)
        staff = (
            (
                await session.execute(
                    select(Staff).where(Staff.is_active.is_(True)).order_by(Staff.created_at, Staff.name, Staff.id)
                )
            )
            .scalars()
            .all()
        )
        return PosBusinessOut(
            business_name=business.name,
            staff=[PosStaffOut.model_validate(s) for s in staff],
            language_preference=business.language_preference or "id",
            timezone=business.timezone,
        )


def _cooldown_message(cooldown) -> str:
    """M15-T12. Says how long to wait, because "salah" for the fourth time with
    no explanation is how a cashier concludes the tablet is broken."""
    if cooldown.failures == 0:
        return "PIN yang tadi masih dicek — coba sekali lagi"
    seconds = cooldown.seconds
    if seconds < 60:
        wait = f"{seconds} detik"
    else:
        wait = f"{(seconds + 59) // 60} menit"
    return f"Terlalu banyak PIN salah — tunggu {wait} lalu coba lagi"


@router.post("/login", response_model=PosLoginOut)
async def pos_login(payload: PosLoginIn, x_till_device: str | None = Header(default=None)):
    """PIN entry is throttled per staff member and per device (M15-T12): an
    escalating cooldown, never a lock, because a till that stops trading mid-rush
    gets switched off and then nothing is protected."""
    business_id, generation = _pairing_claims(payload.pairing_token)
    async with tenant_session(business_id) as session:
        business = await _live_business(session, business_id, generation)
        # Before the PIN is even looked at: the wrong device learns nothing
        # about which PINs are right, and earns nobody a cooldown.
        _refuse_other_device(business, x_till_device)
        who = pin_guard.staff_subject(payload.staff_id)
        device = pin_guard.device_subject(business.pairing_generation)
        for scope, subject in (("pos_login", who), ("pos_device", device)):
            cooling = await pin_guard.check(session, business_id, scope, subject, path="/pos/login")
            if cooling is not None:
                raise HTTPException(status_code=429, detail=_cooldown_message(cooling))

        staff = await session.get(Staff, payload.staff_id)
        if staff is None or not staff.is_active or not await asyncio.to_thread(verify_pin, payload.pin, staff.pin_hash):
            # One message for both wrong-person and wrong-PIN: no oracle. The
            # count is still kept against the id that was tried, so guessing
            # against a staff member who does not exist is throttled too.
            earned = None
            for scope, subject in (("pos_login", who), ("pos_device", device)):
                hit = await pin_guard.record_failure(business_id, scope, subject, path="/pos/login")
                earned = earned or hit
            if earned is not None:
                raise HTTPException(status_code=429, detail=_cooldown_message(earned))
            raise HTTPException(status_code=401, detail="PIN salah — coba lagi")

        # Right first time or right in the end: either way it is forgiven.
        await pin_guard.clear(session, business_id, "pos_login", who)
        await pin_guard.clear(session, business_id, "pos_device", device)
        await _bind_first_device(session, business, x_till_device)
        token = create_token(
            business_id=str(business_id), scope="pos", staff_id=str(staff.id),
            generation=business.pairing_generation, extra={"pm": pin_mark(staff.pin_hash)},
        )
        return PosLoginOut(token=token, staff_name=staff.name, business_name=business.name)


@router.get("/items", response_model=list[ItemOut])
async def pos_items(ctx: PosCtx):
    items = (
        (await ctx.session.execute(select(Item).order_by(Item.name))).scalars().all()
    )
    variants = (
        await ctx.session.execute(
            select(ItemVariant)
            .where(ItemVariant.is_active.is_(True))
            .order_by(ItemVariant.is_default.desc(), ItemVariant.sell_price, ItemVariant.name)
        )
    ).scalars().all()
    by_item: dict[uuid.UUID, list[ItemVariant]] = {}
    for v in variants:
        by_item.setdefault(v.item_id, []).append(v)
    from app.services.catalog import modifier_catalog

    groups_by_item = await modifier_catalog(ctx.session)
    shelf = await free_items.Shelf.look(ctx.session)
    return [
        ItemOut(
            id=i.id, name=i.name, unit=i.unit, current_stock=i.current_stock, sell_price=i.sell_price,
            reorder_threshold=i.reorder_threshold, made_to_order=shelf.made_to_order(i.id), prep_station=i.prep_station,
            menu_category=i.menu_category,
            available=await shelf.on_the_menu(i.id), left=max(shelf.left.get(i.id, Decimal(0)), Decimal(0)),
            variants=[
                TillVariantOut(id=v.id, name=v.name, sell_price=v.sell_price, is_default=v.is_default, available=await shelf.is_there(i.id, v.id),
                               servings_left=await shelf.servings(i.id, v.id) if shelf.recipes.get(v.id) else None)
                for v in by_item.get(i.id, [])
            ],
            modifier_groups=[
                PosModifierGroupOut(
                    id=g.id, name=g.name, selection=g.selection, is_required=g.is_required,
                    min_select=g.min_select, max_select=g.max_select,
                    modifiers=[PosModifierOut.model_validate(m) for m in mods],
                )
                for g, mods in groups_by_item.get(i.id, [])
            ],
        )
        for i in items
    ]


# ── A shift before selling (till-4) ─────────────────────────────────────────

SHIFT_REQUIRED = "Shift belum dibuka — buka shift dan isi modal awal di laci dulu, baru terima pembayaran"


async def require_open_shift(ctx) -> None:
    """The owner's rule (1 Oct 2026): no money is taken at the till until the
    cashier has counted the opening cash into the drawer. A café that has not
    switched it on (`businesses.require_shift`) sells without a shift, as M7-T1
    always allowed."""
    from app.services.shifts import open_shift_id

    business = await ctx.session.get(Business, ctx.business_id)
    if business is not None and business.require_shift and await open_shift_id(ctx.session, ctx.staff_id) is None:
        raise HTTPException(status_code=409, detail=SHIFT_REQUIRED)


@router.get("/config", response_model=PosConfigOut)
async def pos_config(ctx: PosCtx):
    """What the till needs to know about how this café works."""
    from app.services.receipt_delivery import whatsapp_live

    business = await ctx.session.get(Business, ctx.business_id)
    return PosConfigOut(
        require_shift=bool(business and business.require_shift),
        receipt_mode=business.receipt_mode if business else "always",
        whatsapp_receipts=whatsapp_live(),
        language_preference=(business.language_preference if business else "id") or "id",
        timezone=business.timezone if business else None,
        day_start_hour=business.day_start_hour if business else 0,
    )


_RECEIPT_CHOICE_ERRORS = {
    "choice": (422, "Pilihan struk tidak dikenali"),
    "not_paid": (409, "Struk hanya untuk transaksi yang sudah dibayar"),
    "whatsapp_off": (409, "Struk lewat WhatsApp belum aktif — pilih Kertas atau QR"),
}


@router.post("/orders/{order_id}/receipt-choice", response_model=ReceiptChoiceOut)
@sets
async def pos_receipt_choice(order_id: uuid.UUID, payload: ReceiptChoiceIn, ctx: PosCtx):
    """till-5b: what the customer asked for after paying. Kertas prints (once),
    QR and WhatsApp hand back a code to show, Tidak perlu prints nothing. The
    slips for the Bar/Dapur were never waiting on this."""
    from app.models import Order
    from app.services.receipt_delivery import ReceiptChoiceInvalid, choose_receipt

    order = await ctx.session.get(Order, order_id)
    if order is None:
        raise HTTPException(status_code=404, detail="Transaksi tidak ditemukan")
    try:
        out = await choose_receipt(ctx.session, order, payload.choice, staff_id=ctx.staff_id)
    except ReceiptChoiceInvalid as exc:
        status, detail = _RECEIPT_CHOICE_ERRORS[exc.code]
        raise HTTPException(status_code=status, detail=detail)
    return ReceiptChoiceOut(**out)


@router.post("/sales", response_model=SaleOut)
async def pos_record_sale(payload: SaleIn, ctx: PosCtx):
    await require_open_shift(ctx)
    start = time.perf_counter()
    try:
        recorded = await record_sale(
            ctx.session,
            business_id=ctx.business_id,
            staff_id=ctx.staff_id,
            item_id=payload.item_id,
            quantity=payload.quantity,
        )
    except ItemNotFound:
        raise HTTPException(status_code=404, detail="Barang tidak ditemukan")
    except InsufficientStock as exc:
        raise HTTPException(
            status_code=409,
            detail=_short_text(exc.item_name, exc.available, exc.unit, exc.dish),
        )
    except PricingInvalid as exc:
        raise pricing_error(exc)

    # Synchronous velocity check (Section 7): sudden depletion surfaces now,
    # not at the next nightly cron.
    await check_low_stock_for_item(ctx.session, ctx.business_id, payload.item_id)

    ctx.session.add(
        RequestLog(
            business_id=ctx.business_id,
            channel="pos",
            path="/pos/sales",
            latency_ms=int((time.perf_counter() - start) * 1000),
            status="ok",
        )
    )

    line, order = recorded.line, recorded.order
    return SaleOut(
        id=line.id,
        item_id=line.item_id,
        item_name=recorded.item_name,
        quantity=line.quantity,
        unit_price=line.unit_price,
        total_price=line.line_total,
        remaining_stock=recorded.remaining_stock,
        sold_at=order.sold_at,
    )


def _rp(amount) -> str:
    return f"Rp {amount:,.0f}".replace(",", ".")


_PARENT_ERRORS = {   # svc-3
    "not_found": "Pesanan utama tidak ditemukan",
    "unpaid": "Pesanan utama belum dibayar — tambahkan itemnya langsung ke pesanan itu",
    "reversed": "Pesanan utama sudah dibatalkan atau dikembalikan — buat pesanan baru",
}


def choice_missing_message(exc: ChoiceMissing) -> str:
    """svc-1: the one wording for a size nobody chose, at the till and on the menu."""
    return f"Ukuran {exc.item_name} belum dipilih — pilih ukurannya dulu"


_ORDER_TYPE_ERRORS = {   # M11-T3
    "address": "Pesanan antar perlu alamat pengantaran",
    "phone": "Pesanan antar perlu nomor HP penerima — isi nomornya atau pilih pelanggan yang punya nomor",
}

_PRICING_ERRORS = {
    "quantity": "Jumlah harus lebih dari nol",
    "price": "Harga tidak boleh negatif",
    "line_discount": "Diskon baris tidak boleh lebih besar dari harga barisnya",
    "discount": "Diskon tidak boleh lebih besar dari total belanja",
    "promo": "Diskon dan promo melebihi total belanja — kurangi diskonnya",
    "voucher": "Diskon dan voucher melebihi total belanja — kurangi diskonnya",
    "rate": "Pengaturan pajak / service charge tidak valid — periksa di dashboard",
    "mode": "Pengaturan pembulatan tidak valid — periksa di dashboard",
    "unit": "Pengaturan pembulatan tidak valid — periksa di dashboard",
}


def pricing_error(exc: PricingInvalid) -> HTTPException:
    return HTTPException(status_code=422, detail=_PRICING_ERRORS.get(exc.code, "Perhitungan harga tidak valid"))


async def _free_out(session, bill) -> list[FreeItemOut]:
    """The free items a promo owes this bill and the shelf does not have."""
    from app.services.billing import free_lines

    return [FreeItemOut(name=b["item_name"], quantity=b["quantity"], promo_name=b["promo_name"]) for b in await free_lines(session, bill, bill.free.out)]


@router.post("/quote", response_model=QuoteOut)
@not_remembered   # stores nothing
async def pos_quote(payload: QuoteIn, ctx: PosCtx):
    """Price the cart without selling it (M7-T4b): the kiosk shows the customer
    exactly what `POST /pos/orders` will charge, from the same pure function,
    so the screen and the ledger cannot disagree by a rupiah. Writes nothing."""
    # On a table's open bill the lines keep the promos they were ordered with.
    cart = {}
    if payload.order_id is not None:
        order = await ctx.session.get(Order, payload.order_id)
        if order is not None and order.status == "open":
            cart = order.cart or {}
    async with at_hand(ctx.session, ctx.business_id, [l.item_id for l in payload.lines], staff_id=ctx.staff_id, cart=cart):
        quote = await _quote(payload, ctx, cart)
        quote.short = await _short_in_cart(payload, ctx, cart)
        return quote


async def _short_in_cart(payload: QuoteIn, ctx, cart: dict) -> list[str]:
    """What of this cart the payment would refuse, in the words it would use: said while the cashier is
    still putting it together. What the kitchen has already is never in it: that is always paid."""
    shelf = free_items.Shelf.of(ctx.session, held_in(ctx.session))
    shelf.keep(await free_items.promised(ctx.session))       # this bill's own sent lines too
    sent = {l["uid"]: l["item_id"] for l in cart.get("lines", []) if l.get("uid") and l.get("sent_batch")}
    out = []
    for l in payload.lines:
        if l.uid is not None and sent.get(l.uid) == str(l.item_id):
            continue
        short = await shelf.order(l.item_id, l.variant_id, l.quantity)
        if short is not None:
            out.append(_shelf_text(short))
    return list(dict.fromkeys(out))


async def _quote(payload: QuoteIn, ctx, cart: dict) -> QuoteOut:
    from app.services.billing import cart_line, price_bill, promos_short
    from app.services.catalog import default_variant
    from app.services.promos import CartLine
    from app.services.vouchers import normalize_code

    stored = {l["uid"]: l for l in cart.get("lines", []) if l.get("uid")}
    lines: list[CartLine] = []
    for l in payload.lines:
        known = stored.get(l.uid)
        if known is not None and known.get("sent_batch") and known["item_id"] == str(l.item_id):
            lines.append(cart_line(known))      # it went out: its price, choices and discount stand
            continue
        item = await ctx.session.get(Item, l.item_id)
        if item is None:
            raise HTTPException(status_code=404, detail="Barang tidak ditemukan")
        if l.variant_id is not None:
            variant = await ctx.session.get(ItemVariant, l.variant_id)
            if variant is None or variant.item_id != item.id or not variant.is_active:
                raise HTTPException(status_code=404, detail="Varian barang tidak ditemukan atau sudah tidak aktif")
        else:
            variant = await default_variant(ctx.session, item.id)
        base = Decimal(variant.sell_price) if variant is not None else Decimal(item.sell_price)
        extras = Decimal(0)
        for mid in dict.fromkeys(l.modifier_ids):   # the sale counts each choice once
            m = await ctx.session.get(Modifier, mid)
            group = await ctx.session.get(ModifierGroup, m.group_id) if m is not None else None
            if group is None or group.item_id != item.id or not (group.is_active and m.is_active):
                raise HTTPException(status_code=422, detail="Pilihan tambahan tidak dikenali atau sudah tidak aktif")
            extras += Decimal(m.price_delta)
        promos = known.get("promos") if known is not None and known["item_id"] == str(l.item_id) else None
        lines.append(CartLine(item_id=l.item_id, unit_price=(base + extras).quantize(Decimal("0.01")), quantity=l.quantity,
                              line_discount=l.line_discount, promos=frozenset(promos) if promos is not None else None,
                              variant_id=variant.id if variant is not None else None))

    async def run(voucher_code):
        try:
            return await price_bill(ctx.session, ctx.business_id, lines, at=datetime.now(timezone.utc), order_type=payload.order_type,
                                    bill_discount=payload.bill_discount, voucher_code=voucher_code, cart=cart, order_id=payload.order_id)
        except PricingInvalid as exc:
            raise pricing_error(exc)

    # A voucher code (M8-T4): validated here so the cashier sees why it fails; the use is only taken by the sale.
    voucher_error = None
    try:
        bill = await run(payload.voucher_code)
    except VoucherInvalid as exc:
        voucher_error = _voucher_message(exc)
        bill = await run(None)
    figures, promo, config = bill.priced, bill.promo, bill.config
    item_ids = [l.item_id for l in payload.lines] + [b.item_id for b in promo.bonus_lines]
    bonus_names = [None] * len(payload.lines) + [b.promo_name for b in promo.bonus_lines]
    return QuoteOut(
        subtotal=figures.subtotal, discount_total=figures.discount_total, promo_total=figures.promo_total,
        promos=[QuotePromoOut(promo_id=a.promo_id, name=a.promo_name, amount=a.amount, bonus_quantity=a.bonus_quantity) for a in promo.applications],
        voucher_total=figures.voucher_total, voucher_code=normalize_code(payload.voucher_code) if payload.voucher_code and not voucher_error else None,
        voucher_error=voucher_error,
        service_charge=figures.service_charge, delivery_fee=figures.delivery_fee,
        tax_total=figures.tax_total, tax_inclusive=figures.tax_inclusive, rounding=figures.rounding, total=figures.total,
        discount_requires_pin=config.discount_requires_pin,
        tax_label=config.tax_label, tax_rate=config.tax_rate, priced_at=bill.at,
        bonus_out=await _free_out(ctx.session, bill), promos_short=promos_short(bill),
        lines=[
            QuoteLineOut(item_id=iid, unit_price=pl.unit_price, quantity=pl.quantity, gross=pl.gross,
                         line_discount=pl.line_discount, line_total=pl.line_total, promo_discount=pl.promo_discount,
                         is_bonus=name is not None, promo_name=name)
            for iid, name, pl in zip(item_ids, bonus_names, figures.lines)
        ],
    )


def _say_again(response: Response | None, at: datetime) -> None:
    if response is not None:   # None: called by our own code, not over HTTP
        response.headers.update(said_again(at))


def _undone(status: str) -> HTTPException:
    """The payment did arrive once and was undone since. Answering it again as
    paid would send the customer away without paying."""
    return HTTPException(status_code=409, detail=_UNDONE[status], headers={"X-Once": "undone"})


_UNDONE = {
    "voided": "Penjualan ini tadi sudah tercatat, lalu dibatalkan. Jadi belum lunas. Kalau tetap beli, catat sebagai penjualan baru.",
    "refunded": "Penjualan ini tadi sudah tercatat, lalu uangnya dikembalikan. Jadi belum lunas. Kalau tetap beli, catat sebagai penjualan baru.",
}


@router.post("/orders", response_model=OrderOut, status_code=201)
async def pos_create_order(payload: OrderIn, ctx: PosCtx, response: Response = None):
    """A multi-line order with one or more payments (M3-T3). All-or-nothing:
    an out-of-stock line or payments that do not add up leave nothing behind."""
    start = time.perf_counter()
    await take_turn(ctx.session, ctx.business_id, sale=True, items=[l.item_id for l in payload.lines])
    specs = [
        OrderLineSpec(item_id=l.item_id, variant_id=l.variant_id, modifier_ids=list(l.modifier_ids),
                      quantity=l.quantity, notes=l.notes,
                      line_discount=l.line_discount)
        for l in payload.lines
    ]
    from app.services.tickets import find_by_client_ref, replay_created

    replayed = await find_by_client_ref(ctx.session, ctx.business_id, payload.client_ref)
    if replayed is not None:
        if replayed.status == "open":
            raise HTTPException(status_code=409, detail="Kode transaksi ini dipakai pesanan yang belum dibayar — muat ulang kasir")
        if replayed.status in _UNDONE:
            raise _undone(replayed.status)
        _say_again(response, replayed.sold_at)
        return await _order_out(ctx.session, await replay_created(ctx.session, replayed))
    if await order_ref_ended(ctx, payload.client_ref):
        raise too_late()   # the till has said that this one did not arrive
    # A replay of a sale already made is answered above; new money needs a shift.
    try:
        async with at_hand(ctx.session, ctx.business_id, [l.item_id for l in specs], staff_id=ctx.staff_id):
            await require_open_shift(ctx)
            await require_explicit_choices(ctx.session, specs)
            created = await create_order(
                ctx.session,
                business_id=ctx.business_id,
                staff_id=ctx.staff_id,
                order_type=payload.order_type,
                lines=specs,
                payments=[PaymentSpec(method=p.method, amount=p.amount, reference=p.reference, tendered=p.tendered) for p in payload.payments],
                bill_discount=payload.bill_discount,
                manager_pin=payload.manager_pin,
                customer_id=payload.customer_id,
                voucher_code=payload.voucher_code,
                table_label=payload.table_label,
                delivery_address=payload.delivery_address,
                guest_name=payload.guest_name,
                guest_phone=payload.guest_phone,
                parent_order_id=payload.parent_order_id,
                external_ref=payload.external_ref,
                price_at=price_moment(payload.priced_at),
                client_ref=payload.client_ref or None,
                watch_stock=True,
                tables_first=True,
            )
    except ParentOrderInvalid as exc:
        raise HTTPException(status_code=409, detail=_PARENT_ERRORS[exc.code])
    except ChoiceMissing as exc:
        raise HTTPException(status_code=422, detail=choice_missing_message(exc))
    except OrderTypeInvalid as exc:
        raise HTTPException(status_code=422, detail=_ORDER_TYPE_ERRORS[exc.code])
    except VoucherInvalid as exc:
        raise HTTPException(status_code=409 if exc.code == "used_up" else 422, detail=_voucher_message(exc))
    except CustomerInvalid:
        raise HTTPException(status_code=404, detail="Pelanggan tidak ditemukan atau sudah tidak aktif")
    except InsufficientPoints as exc:
        raise HTTPException(status_code=409, detail=f"Poin tidak cukup — butuh {exc.needed}, tersedia {exc.available}")
    except PointsInvalid as exc:
        raise HTTPException(status_code=422, detail=_POINTS_ERRORS.get(exc.code, "Pembayaran poin tidak valid").format(exc.detail))
    except DiscountNeedsManager:
        raise HTTPException(status_code=403, detail="Diskon perlu PIN manajer — minta pemilik atau manajer memasukkan PIN-nya")
    except ManagerPinThrottled as exc:
        raise HTTPException(status_code=429, detail=_cooldown_message(exc.cooldown))
    except ManagerPinRejected:
        raise HTTPException(status_code=403, detail="PIN manajer salah — minta pemilik atau manajer untuk memasukkan PIN-nya")
    except PricingInvalid as exc:
        raise pricing_error(exc)
    except ItemNotFound:
        raise HTTPException(status_code=404, detail="Barang tidak ditemukan")
    except VariantNotFound:
        raise HTTPException(status_code=404, detail="Varian barang tidak ditemukan atau sudah tidak aktif")
    except RecipeUnitMismatch as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Bahan '{exc.component_name}' belum punya satuan — atur satuannya di dashboard dulu",
        )
    except ModifierSelectionInvalid as exc:
        messages = {
            "unknown": "Pilihan tambahan tidak dikenali atau sudah tidak aktif",
            "required": f"Pilihan '{exc.group_name}' wajib diisi",
            "single": f"Pilihan '{exc.group_name}' hanya boleh satu",
            "max": f"Pilihan '{exc.group_name}' melebihi batas maksimal",
        }
        raise HTTPException(status_code=422, detail=messages[exc.code])
    except InsufficientStock as exc:
        raise HTTPException(
            status_code=409,
            detail=_short_text(exc.item_name, exc.available, exc.unit, exc.dish),
        )
    except PaymentMismatch as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Pembayaran {_rp(exc.paid)} tidak sama dengan total {_rp(exc.total)}",
        )

    ctx.session.add(
        RequestLog(
            business_id=ctx.business_id,
            channel="pos",
            path="/pos/orders",
            latency_ms=int((time.perf_counter() - start) * 1000),
            status="ok",
        )
    )
    return await _order_out(ctx.session, created)


async def _order_out(session, created) -> OrderOut:
    order = created.order
    from app.services.points import points_of_order

    earned, redeemed = created.points or await points_of_order(session, order.id)
    return OrderOut(
        id=order.id,
        order_type=order.order_type,
        table_label=order.table_label,
        delivery_address=order.delivery_address,
        delivery_fee=order.delivery_fee,
        customer_id=order.customer_id,
        points_earned=earned,
        points_redeemed=redeemed,
        subtotal=order.subtotal,
        discount_total=order.discount_total,
        promo_total=order.promo_total,
        voucher_total=order.voucher_total,
        service_charge=order.service_charge,
        tax_total=order.tax_total,
        rounding=order.rounding,
        total=order.total,
        sold_at=order.sold_at,
        parent_order_id=order.parent_order_id,
        parent_number=order_number(order.parent_order_id) if order.parent_order_id else None,
        order_no=service_label(order), batch_no=order.batch_no or 0,
        bonus_out=[FreeItemOut(name=b["item_name"], quantity=b["quantity"], promo_name=b["promo_name"])
                   for b in (order.cart or {}).get("bonus_out", [])],
        lines=[
            OrderLineOut(
                id=cl.line.id, item_id=cl.line.item_id, variant_id=cl.line.variant_id, item_name=cl.item_name,
                quantity=cl.line.quantity,
                unit_price=cl.line.unit_price, line_discount=cl.line.line_discount, line_total=cl.line.line_total,
                remaining_stock=cl.remaining_stock,
                modifiers=[LineModifierOut(name=m.name, price_delta=m.price_delta) for m in cl.modifiers],
            )
            for cl in created.lines
        ],
        payments=[PaymentOut(id=p.id, method=p.method, amount=p.amount, reference=p.reference, tendered=p.tendered) for p in created.payments],
    )


# ── The e-menu queue (M11-T1) ────────────────────────────────────────────────
#
# Tickets placed from the QR menu are open rows in this business's own orders
# table. The till lists them, settles one by taking payment (the ordinary sale,
# written on the ticket's row) or cancels one it cannot serve.


@router.get("/tickets", response_model=list[PosTicketOut])
async def pos_tickets(ctx: PosCtx):
    from app.api.menu import ticket_out
    from app.services.pricing import pricing_config
    from app.services.tickets import open_tickets

    config = await pricing_config(ctx.session, ctx.business_id)
    return [ticket_out(t, PosTicketOut, config=config) for t in await open_tickets(ctx.session)]


@router.post("/tickets/{order_id}/settle", response_model=OrderOut)
async def pos_settle_ticket(order_id: uuid.UUID, payload: TicketSettleIn, ctx: PosCtx, response: Response = None):
    """Payment for a guest's ticket: exactly what `POST /pos/orders` does, on
    the ticket's own row. All-or-nothing; a second till gets 409."""
    from app.services.orders import TicketNotOpen
    from app.services.tickets import OrderChanged, PricesChanged, TicketNotFound, find_by_client_ref, get_open_order, settle_ticket

    start = time.perf_counter()
    await take_turn(ctx.session, ctx.business_id, sale=True)
    try:
        # The lock on the reference comes before the row is read, so a second
        # copy of the same tap waits for the first and then replays it (svc-2).
        await find_by_client_ref(ctx.session, ctx.business_id, payload.client_ref)
        ticket = await get_open_order(ctx.session, order_id)
        # A payment already taken is answered again; new money needs a shift.
        if payload.client_ref and (ticket.cart or {}).get("paid_ref") == payload.client_ref:
            if ticket.status in _UNDONE:
                raise _undone(ticket.status)
            _say_again(response, ticket.sold_at)
            paid_before = True
        else:
            if await order_ref_ended(ctx, payload.client_ref):
                raise too_late()
            paid_before = False
        cart = ticket.cart or {}
        async with at_hand(ctx.session, ctx.business_id, [uuid.UUID(l["item_id"]) for l in cart.get("lines", [])], staff_id=ctx.staff_id, cart=cart):
            if not paid_before:
                await require_open_shift(ctx)
            created = await settle_ticket(
                ctx.session, business_id=ctx.business_id, ticket=ticket, staff_id=ctx.staff_id,
                payments=[PaymentSpec(method=p.method, amount=p.amount, reference=p.reference, tendered=p.tendered) for p in payload.payments],
                bill_discount=payload.bill_discount, manager_pin=payload.manager_pin,
                customer_id=payload.customer_id, voucher_code=payload.voucher_code,
                expected_rev=payload.rev, client_ref=payload.client_ref,
                price_at=price_moment(payload.priced_at) if payload.priced_at is not None else None,
            )
    except TicketNotFound:
        raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
    except TicketNotOpen as exc:
        raise HTTPException(status_code=409, detail=_TICKET_CLOSED.get(exc.status, "Pesanan ini sudah diproses"))
    except OrderChanged as exc:
        raise HTTPException(status_code=409, detail=order_changed_message(exc))
    except PricesChanged as exc:
        raise HTTPException(status_code=409, detail=prices_changed_message(exc))
    except ParentOrderInvalid as exc:
        raise HTTPException(status_code=409, detail=_PARENT_ERRORS[exc.code])
    except OrderTypeInvalid as exc:
        raise HTTPException(status_code=422, detail=_ORDER_TYPE_ERRORS[exc.code])
    except VoucherInvalid as exc:
        raise HTTPException(status_code=409 if exc.code == "used_up" else 422, detail=_voucher_message(exc))
    except CustomerInvalid:
        raise HTTPException(status_code=404, detail="Pelanggan tidak ditemukan atau sudah tidak aktif")
    except InsufficientPoints as exc:
        raise HTTPException(status_code=409, detail=f"Poin tidak cukup — butuh {exc.needed}, tersedia {exc.available}")
    except PointsInvalid as exc:
        raise HTTPException(status_code=422, detail=_POINTS_ERRORS.get(exc.code, "Pembayaran poin tidak valid").format(exc.detail))
    except DiscountNeedsManager:
        raise HTTPException(status_code=403, detail="Diskon perlu PIN manajer — minta pemilik atau manajer memasukkan PIN-nya")
    except ManagerPinThrottled as exc:
        raise HTTPException(status_code=429, detail=_cooldown_message(exc.cooldown))
    except ManagerPinRejected:
        raise HTTPException(status_code=403, detail="PIN manajer salah — minta pemilik atau manajer untuk memasukkan PIN-nya")
    except PricingInvalid as exc:
        raise pricing_error(exc)
    except (ItemNotFound, VariantNotFound):
        raise HTTPException(status_code=409, detail="Menu di pesanan ini sudah tidak ada — batalkan pesanan dan buat ulang di kasir")
    except ModifierSelectionInvalid:
        raise HTTPException(status_code=409, detail="Pilihan tambahan di pesanan ini sudah tidak berlaku — batalkan dan buat ulang di kasir")
    except InsufficientStock as exc:
        raise HTTPException(status_code=409, detail=_short_text(exc.item_name, exc.available, exc.unit, exc.dish))
    except PaymentMismatch as exc:
        raise HTTPException(status_code=422, detail=f"Pembayaran {_rp(exc.paid)} tidak sama dengan total {_rp(exc.total)}")

    ctx.session.add(RequestLog(
        business_id=ctx.business_id, channel="pos", path="/pos/tickets/settle",
        latency_ms=int((time.perf_counter() - start) * 1000), status="ok",
    ))
    return await _order_out(ctx.session, created)


_TICKET_CLOSED = {
    "completed": "Pesanan ini sudah dibayar di kasir lain",
    "voided": "Pesanan ini sudah dibatalkan",
    "refunded": "Pesanan ini sudah dibayar dan dikembalikan",
}


@router.post("/tickets/{order_id}/cancel", response_model=PosTicketOut)
@sets
async def pos_cancel_ticket(order_id: uuid.UUID, payload: TicketCancelIn, ctx: PosCtx):
    from app.api.menu import ticket_out
    from app.services.orders import TicketNotOpen
    from app.services.bills import ReasonRequired
    from app.services.tickets import TicketNotFound, cancel_ticket, get_open_order

    try:
        ticket = await get_open_order(ctx.session, order_id)
        ticket = await cancel_ticket(ctx.session, ticket=ticket, reason=payload.reason, staff_id=ctx.staff_id)
    except TicketNotFound:
        raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
    except TicketNotOpen as exc:
        raise HTTPException(status_code=409, detail=_TICKET_CLOSED.get(exc.status, "Pesanan ini sudah diproses"))
    except ReasonRequired:
        raise HTTPException(status_code=422, detail=_REASON_REQUIRED)
    from app.services.pricing import pricing_config

    config = await pricing_config(ctx.session, ctx.business_id)
    return ticket_out(ticket, PosTicketOut, config=config)


def prices_changed_message(exc) -> str:
    """svc-5: name what moved, so the cashier can say it to the customer."""
    parts = []
    for ch in exc.changes[:3]:
        if ch.now is None:
            parts.append(f"{ch.name} sudah tidak tersedia")
        else:
            parts.append(f"{ch.name} {_rp(ch.was)} → {_rp(ch.now)}")
    more = f" dan {len(exc.changes) - 3} lainnya" if len(exc.changes) > 3 else ""
    return f"Harga berubah sejak dipesan: {'; '.join(parts)}{more} — perbarui pesanan dan konfirmasi ke pelanggan dulu"


def order_changed_message(exc) -> str:
    """svc-2: somebody else got to this order first. Say what happened, so the
    cashier reloads instead of retrying the same stale action."""
    if exc.status in _TICKET_CLOSED:
        return _TICKET_CLOSED[exc.status]
    return "Pesanan ini baru saja diubah di perangkat lain — muat ulang dulu, lalu periksa isinya"


# ── Open orders and the active-orders workspace (svc-2) ─────────────────────


async def _price_errors(fn):
    """The cart-pricing failures, in the till's own words."""
    from app.services.tickets import QueueFull, TicketUnavailable

    try:
        return await fn()
    except QueueFull:
        raise HTTPException(status_code=429, detail="Terlalu banyak pesanan tersimpan yang belum dibayar — selesaikan atau batalkan dulu")
    except TicketUnavailable as exc:
        short = exc.short
        raise HTTPException(status_code=409, detail=_shelf_text(short) if short.lacks or short.unreadable
                            else f"Stok {exc.item_name} sedang habis — hapus dari pesanan atau ganti menu")
    except ChoiceMissing as exc:
        raise HTTPException(status_code=422, detail=choice_missing_message(exc))
    except ItemNotFound:
        raise HTTPException(status_code=404, detail="Barang tidak ditemukan")
    except VariantNotFound:
        raise HTTPException(status_code=404, detail="Ukuran barang tidak ditemukan atau sudah tidak aktif")
    except PricingInvalid as exc:
        raise pricing_error(exc)
    except ModifierSelectionInvalid as exc:
        messages = {
            "unknown": "Pilihan tambahan tidak dikenali atau sudah tidak aktif",
            "required": f"Pilihan '{exc.group_name}' wajib diisi",
            "single": f"Pilihan '{exc.group_name}' hanya boleh satu",
            "max": f"Pilihan '{exc.group_name}' melebihi batas maksimal",
        }
        raise HTTPException(status_code=422, detail=messages[exc.code])


_REASON_REQUIRED = "Tulis alasan pembatalan — dapur dan bar perlu tahu kenapa"
_NOT_SENDABLE = {
    "not_dine_in": (422, "Hanya pesanan makan di sini yang dikirim dulu — pesanan bawa pulang dibayar langsung"),
    "no_table": (422, "Isi nomor meja dulu sebelum mengirim pesanan"),
    "addition": (422, "Tambahan untuk struk yang sudah dibayar langsung dibayar, tidak dikirim dulu"),
    "nothing": (409, "Tidak ada item baru untuk dikirim"),
}


def _qty_text(q) -> str:
    q = Decimal(q)
    return str(int(q)) if q == q.to_integral_value() else f"{q.normalize():f}".replace(".", ",")


_MEASURED = {"kg", "g", "gr", "gram", "ons", "l", "lt", "liter", "litre", "ml"}


def _left_text(left, unit: str | None, *, ingredient: bool) -> str:
    """"0,02 kg", "5 liter" and "3": whole pieces of what the customer ordered need no unit."""
    pieces = not ingredient and (unit or "").lower() not in _MEASURED and Decimal(left) == Decimal(left).to_integral_value()
    return _qty_text(left) if pieces or not unit else f"{_qty_text(left)} {unit}"


def _short_text(name: str, left, unit: str | None, dish: str | None) -> str:
    of = f"Stok tidak cukup untuk {dish}" if dish else "Stok tidak cukup"
    return f"{of} — {name} tersisa {_left_text(left, unit, ingredient=dish is not None)}"


def _shelf_text(short: free_items.Short) -> str:
    """What the till says about a line that cannot be ordered, before anybody pays."""
    if short.unreadable:
        return f"{short.item} belum bisa dijual — satuan bahannya belum diatur di dashboard"
    return _short_text(short.lacks or short.item, short.left, short.unit, short.item if short.lacks else None)


async def _bill_errors(fn):
    """The open-bill failures (bill-1), in the till's own words, around the
    cart-pricing ones."""
    from app.services.bills import LineNotFound, NotSendable, ReasonRequired, SentLineLocked, StockShort, TableBusy, table_key
    from app.services.orders import EmptyOrder, TicketNotOpen
    from app.services.tickets import OrderChanged

    try:
        return await _price_errors(fn)
    except TableBusy as exc:
        other = exc.order
        raise HTTPException(
            status_code=409,
            detail=f"Meja {table_key(other.table_label).upper()} sudah punya tagihan terbuka (Pesanan {service_label(other)}) — buka tagihan itu untuk menambah pesanan",
            headers={"X-Open-Bill-Id": str(other.id)},
        )
    except NotSendable as exc:
        code, message = _NOT_SENDABLE[exc.code]
        raise HTTPException(status_code=code, detail=message)
    except SentLineLocked as exc:
        if not exc.name:
            raise HTTPException(status_code=409, detail="Jenis pesanan tidak bisa diubah setelah ada item yang dikirim")
        raise HTTPException(status_code=409, detail=f"{exc.name} sudah dikirim — tidak bisa diubah. Batalkan dengan alasan, lalu tambahkan yang baru")
    except LineNotFound:
        raise HTTPException(status_code=404, detail="Item itu tidak ada di tagihan ini, atau jumlahnya melebihi yang dipesan")
    except ReasonRequired:
        raise HTTPException(status_code=422, detail=_REASON_REQUIRED)
    except DiscountNeedsManager:
        raise HTTPException(status_code=403, detail="Diskon perlu PIN manajer — minta pemilik atau manajer memasukkan PIN-nya")
    except ManagerPinThrottled as exc:
        raise HTTPException(status_code=429, detail=_cooldown_message(exc.cooldown))
    except ManagerPinRejected:
        raise HTTPException(status_code=403, detail="PIN manajer salah — minta pemilik atau manajer untuk memasukkan PIN-nya")
    except StockShort as exc:
        short = exc.short
        raise HTTPException(status_code=409, detail=_shelf_text(short) if short.lacks or short.unreadable else (
            f"Stok {exc.item_name} tidak cukup untuk dikirim — tersisa {_left_text(short.left, short.unit, ingredient=False)} setelah pesanan meja lain"))
    except EmptyOrder:
        raise HTTPException(status_code=422, detail="Pesanan kosong — tambahkan barang atau batalkan pesanan")
    except TicketNotOpen as exc:
        raise HTTPException(status_code=409, detail=_TICKET_CLOSED.get(exc.status, "Pesanan ini sudah diproses"))
    except OrderChanged as exc:
        raise HTTPException(status_code=409, detail=order_changed_message(exc))


def _cart_specs(lines) -> list[OrderLineSpec]:
    return [
        OrderLineSpec(item_id=l.item_id, variant_id=l.variant_id, modifier_ids=list(l.modifier_ids), quantity=l.quantity, notes=l.notes,
                      line_discount=l.line_discount)
        for l in lines
    ]


def _catalogue_of_bill(ctx, order, lines=()):
    """What is on an open bill, and what `lines` add to it (services/at_hand.py)."""
    items = {uuid.UUID(l["item_id"]) for l in (order.cart or {}).get("lines", [])} | {l.item_id for l in lines}
    return at_hand(ctx.session, ctx.business_id, items, staff_id=ctx.staff_id, cart=order.cart)


async def _active_views(session, orders, tickets_by_id=None):
    """Unpaid carts and paid-not-handed-over tickets, in one shape."""
    from datetime import datetime

    from app.api.menu import bonus_out
    from app.schemas.menu import ActiveLineOut, ActiveOrderOut, CancelledLineOut
    from app.services.bills import spec_of
    from app.services.kitchen import order_code

    staff_ids = {o.staff_id for o in orders if o.staff_id}
    names = {}
    if staff_ids:
        names = dict((await session.execute(select(Staff.id, Staff.name).where(Staff.id.in_(staff_ids)))).all())
    from app.services.service_numbers import service_day

    today = await service_day(session, orders[0].business_id) if orders else None
    from app.schemas.menu import PrintSummaryOut
    from app.services.printing import display_status, is_move, jobs_for_orders

    jobs_by_order = await jobs_for_orders(session, [o.id for o in orders])
    parents = {}
    parent_ids = {getattr(o, "parent_order_id", None) for o in orders} - {None}
    if parent_ids:
        from app.models import Order as _Order

        for pid in parent_ids:
            parents[pid] = await session.get(_Order, pid)
    from app.services.tickets import catalogue_of, price_changes

    catalogue = await catalogue_of(session, orders)  # noqa: F841 (held, so that price_changes finds it loaded)
    out = []
    for o in orders:
        cart = o.cart or {}
        ticket = (tickets_by_id or {}).get(o.id)
        if o.status == "open":
            lines = [
                ActiveLineOut(
                    name=l["item_name"], size=l.get("variant_name"), quantity=l["quantity"],
                    modifiers=list(l.get("modifier_names", [])), notes=l.get("notes"), line_total=l.get("line_total"),
                    item_id=uuid.UUID(l["item_id"]), variant_id=uuid.UUID(l["variant_id"]) if l.get("variant_id") else None,
                    modifier_ids=[uuid.UUID(m) for m in l.get("modifier_ids", [])],
                    uid=l.get("uid"), sent_batch=l.get("sent_batch"),
                    from_guest=bool(l.get("guest_ref")), guest_name=l.get("guest_name"),
                    line_discount=l.get("line_discount") or 0, promo_discount=l.get("promo_discount") or 0,
                    discount_approved=Decimal(l.get("line_discount") or 0) > 0 and spec_of(l).unapproved_discount == 0,
                )
                for l in cart.get("lines", [])
            ]
        elif ticket is not None:
            lines = [
                ActiveLineOut(name=l.item_name or l.name, size=l.size, quantity=l.quantity, modifiers=l.modifiers, notes=l.notes,
                              done=getattr(l, "done", False))
                for l in ticket.lines
            ]
        else:
            lines = []
        payment = {"open": "unpaid", "completed": "paid", "voided": "cancelled" if o.cart is not None and "cancelled" in cart else "reversed",
                   "refunded": "reversed"}.get(o.status, "paid")
        parent = parents.get(getattr(o, "parent_order_id", None))
        changes = []
        if o.status == "open":
            from app.schemas.menu import PriceChangeOut

            changes = [PriceChangeOut(name=ch.name, was=ch.was, now=ch.now) for ch in await price_changes(session, o)]
        # One entry per piece of paper: an open bill has a slip per send
        # (bill-1), so a failed first slip is not hidden behind a later one.
        summaries: dict[tuple, PrintSummaryOut] = {}
        key_of: dict = {}
        for j in jobs_by_order.get(o.id, []):
            if j.copy == "reprint":
                key = key_of.get(j.reprint_of)
                if key in summaries:
                    summaries[key].reprints += 1
                    summaries[key].job_id, summaries[key].status = j.id, display_status(j)
                continue
            parts = j.dedupe_key.split(":")
            batch = int(parts[2]) if len(parts) > 3 and parts[1] == "send" else None
            key = (j.kind, batch, j.dedupe_key)
            key_of[j.id] = key
            summaries[key] = PrintSummaryOut(job_id=j.id, kind=j.kind, printer=j.printer, status=display_status(j), batch=batch,
                                             moved=is_move(j))
        out.append(ActiveOrderOut(
            subtotal=o.subtotal, discount_total=o.discount_total, promo_total=o.promo_total,
            bonus=bonus_out(cart) if o.status == "open" else [],
            bonus_out=bonus_out(cart, "bonus_out") if o.status == "open" else [],
            promos_short=cart.get("promos_short", []) if o.status == "open" else [],
            nota_total=next((b["total"] for b in reversed(cart.get("batches", [])) if b.get("total")), None),
            nota_promos=next((b.get("promos", []) for b in reversed(cart.get("batches", [])) if b.get("total")), []),
            sent_batches=len(cart.get("batches", [])),
            unsent_count=sum(1 for l in cart.get("lines", []) if not l.get("sent_batch")) if o.status == "open" else 0,
            cancelled_lines=[
                CancelledLineOut(name=v["item_name"], size=v.get("variant_name"), quantity=v["quantity"],
                                 modifiers=list(v.get("modifier_names", [])), sent_batch=v["sent_batch"], reason=v["reason"],
                                 at=datetime.fromisoformat(v["at"]))
                for v in cart.get("voids", [])
            ],
            print_jobs=list(summaries.values()),
            order_no=service_label(o), service_date=o.service_date, batch_no=o.batch_no or 0,
            external_ref=o.external_ref, previous_day=bool(today and o.service_date and o.service_date < today),
            price_changes=changes,
            id=o.id, code=order_code(o), number=order_number(o.id), source=o.source, status=o.status, payment=payment,
            prep=ticket.state if ticket is not None else None,
            order_type=o.order_type, table_label=o.table_label, guest_name=o.guest_name, note=cart.get("note"),
            placed_at=o.created_at, paid_at=o.sold_at if o.status != "open" else None,
            prep_since=ticket.state_since if ticket is not None else None,
            total=o.total, is_estimate=o.status == "open", rev=int(cart.get("rev", 0)),
            staff_name=names.get(o.staff_id), lines=lines,
            parent_id=parent.id if parent is not None else None,
            parent_code=order_code(parent) if parent is not None else None,
        ))
    return out


@router.get("/active-orders", response_model=list[ActiveOrderOut])
async def pos_active_orders(ctx: PosCtx):
    """Everything the counter still owes someone (svc-2): unpaid carts from the
    till and the QR menu, and paid orders the kitchen has not handed over.
    Oldest first — the customer who has waited longest is at the top."""
    from dataclasses import replace

    from app.models import Order as _Order
    from app.schemas.menu import ActiveOrderOut  # noqa: F401 (response shape)
    from app.services.kitchen import STATES, board
    from app.services.tickets import open_orders

    unpaid = await open_orders(ctx.session)
    tickets = {}
    for t in await board(ctx.session):
        if t.paid:
            # A paid bill can still have several sends in the kitchen; the counter owes it once.
            seen = tickets.get(t.bill_id)
            tickets[t.bill_id] = t if seen is None else replace(
                seen, lines=seen.lines + t.lines, state=min(seen.state, t.state, key=STATES.index))
    paid = list((await ctx.session.execute(select(_Order).where(_Order.id.in_(list(tickets))))).scalars()) if tickets else []
    views = await _active_views(ctx.session, unpaid + paid, tickets)
    return sorted(views, key=lambda v: (v.placed_at, str(v.id)))


@router.get("/open-orders/{order_id}", response_model=ActiveOrderOut)
async def pos_open_order(order_id: uuid.UUID, ctx: PosCtx):
    """One unpaid (or just-settled) held cart, fresh, with its revision."""
    from app.services.tickets import TicketNotFound, get_open_order

    try:
        order = await get_open_order(ctx.session, order_id)
    except TicketNotFound:
        raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
    return (await _active_views(ctx.session, [order]))[0]


@router.post("/drafts", response_model=ActiveOrderOut, status_code=201)
async def pos_hold_draft(payload: DraftIn, ctx: PosCtx, response: Response = None):
    """Park an unpaid order on the server (svc-2). Replaying `client_ref`
    returns the draft already held."""
    from app.services import bills
    from app.services.tickets import find_by_client_ref, hold_draft

    held = await find_by_client_ref(ctx.session, ctx.business_id, payload.client_ref)
    if held is not None:
        _say_again(response, held.created_at)
    late = await order_ref_ended(ctx, payload.client_ref)
    if late and held is None:
        raise too_late()

    if payload.send:
        await take_turn(ctx.session, ctx.business_id)

    async def run():
        if payload.send and held is None:
            await bills.hold_what_goes(ctx.session, [l.item_id for l in payload.lines])
        order = await hold_draft(
            ctx.session, business_id=ctx.business_id, staff_id=ctx.staff_id, lines=_cart_specs(payload.lines),
            order_type=payload.order_type, table_label=payload.table_label, guest_name=payload.guest_name,
            note=payload.note, client_ref=payload.client_ref, parent_order_id=payload.parent_order_id,
            external_ref=payload.external_ref, price_at=price_moment(payload.priced_at),
        )
        # A replayed "Kirim" finds its bill already sent, and sends nothing twice.
        # Nor does a "Kirim" that arrives after the till has asked about this order.
        if payload.send and not late and bills.unsent_lines(order) and order.status == "open":
            order = await bills.send(ctx.session, order=order, expected_rev=None, staff_id=ctx.staff_id, manager_pin=payload.manager_pin)
        return order

    async with at_hand(ctx.session, ctx.business_id, [l.item_id for l in payload.lines], staff_id=ctx.staff_id):
        try:
            order = await _bill_errors(run)
        except ParentOrderInvalid as exc:
            raise HTTPException(status_code=409, detail=_PARENT_ERRORS[exc.code])
        return (await _active_views(ctx.session, [order]))[0]


@router.put("/open-orders/{order_id}", response_model=ActiveOrderOut)
async def pos_update_open_order(order_id: uuid.UUID, payload: OpenOrderUpdateIn, ctx: PosCtx):
    """Change an unpaid order before payment — a held draft or a guest's QR
    order. Refused with 409 if it was paid, cancelled or edited elsewhere."""
    from app.services.orders import TicketNotOpen
    from app.services.tickets import OrderChanged, TicketNotFound, get_open_order, update_open_order

    if payload.send:
        await take_turn(ctx.session, ctx.business_id)
    try:
        order = await get_open_order(ctx.session, order_id)
    except TicketNotFound:
        raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
    from app.services import bills

    async def run():
        updated = await update_open_order(
            ctx.session, business_id=ctx.business_id, order=order, expected_rev=payload.rev, staff_id=ctx.staff_id,
            lines=_cart_specs(payload.lines), order_type=payload.order_type, table_label=payload.table_label,
            guest_name=payload.guest_name, note=payload.note, external_ref=payload.external_ref,
            line_uids=[l.uid for l in payload.lines], price_at=price_moment(payload.priced_at),
        )
        if payload.send:
            updated = await bills.send(ctx.session, order=updated, expected_rev=None, staff_id=ctx.staff_id, manager_pin=payload.manager_pin)
        return updated

    async with _catalogue_of_bill(ctx, order, payload.lines):
        try:
            order = await _bill_errors(run)
        except TicketNotOpen as exc:
            raise HTTPException(status_code=409, detail=_TICKET_CLOSED.get(exc.status, "Pesanan ini sudah diproses"))
        except OrderChanged as exc:
            raise HTTPException(status_code=409, detail=order_changed_message(exc))
        return (await _active_views(ctx.session, [order]))[0]


@router.post("/open-orders/{order_id}/reprice", response_model=ActiveOrderOut)
@sets
async def pos_reprice_open_order(order_id: uuid.UUID, payload: RepriceIn, ctx: PosCtx):
    """Bring an unpaid order to today's prices without changing what is in it
    (svc-5). A line whose product, size or option is gone cannot be re-priced;
    the cashier edits it out instead."""
    from app.services.orders import TicketNotOpen
    from app.services.tickets import OrderChanged, TicketNotFound, get_open_order, ticket_specs, update_open_order

    try:
        order = await get_open_order(ctx.session, order_id)
    except TicketNotFound:
        raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
    specs = [replace(s, unit_price=None) for s in ticket_specs(order)] if order.status == "open" else []
    uids = [l.get("uid") for l in (order.cart or {}).get("lines", [])] if order.status == "open" else []
    try:
        order = await _bill_errors(lambda: update_open_order(
            ctx.session, business_id=ctx.business_id, order=order, expected_rev=payload.rev, staff_id=ctx.staff_id, lines=specs,
            line_uids=uids,
        ))
    except TicketNotOpen as exc:
        raise HTTPException(status_code=409, detail=_TICKET_CLOSED.get(exc.status, "Pesanan ini sudah diproses"))
    except OrderChanged as exc:
        raise HTTPException(status_code=409, detail=order_changed_message(exc))
    return (await _active_views(ctx.session, [order]))[0]


@router.post("/open-orders/{order_id}/send", response_model=ActiveOrderOut)
@sets
async def pos_send_open_order(order_id: uuid.UUID, payload: SendIn, ctx: PosCtx):
    """Send a table's unsent items to be made (bill-1): the Bar and Dapur slips
    carry only these items, and the front printer gives the table's nota. Only
    the revision the cashier is looking at can be sent; a second tap is a 409."""
    from app.services import bills
    from app.services.tickets import TicketNotFound, get_open_order

    await take_turn(ctx.session, ctx.business_id)
    try:
        order = await get_open_order(ctx.session, order_id)
    except TicketNotFound:
        raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
    async with _catalogue_of_bill(ctx, order):
        order = await _bill_errors(lambda: bills.send(ctx.session, order=order, expected_rev=payload.rev, staff_id=ctx.staff_id,
                                                      manager_pin=payload.manager_pin))
        return (await _active_views(ctx.session, [order]))[0]


@router.post("/open-orders/{order_id}/lines/{uid}/cancel", response_model=ActiveOrderOut)
@sets
async def pos_cancel_sent_line(order_id: uuid.UUID, uid: str, payload: LineCancelIn, ctx: PosCtx):
    """Take a sent item off a table's bill (bill-1). The cashier's call, no PIN;
    the reason is kept and printed for the station that may be making it."""
    from app.services import bills
    from app.services.tickets import TicketNotFound, get_open_order

    try:
        order = await get_open_order(ctx.session, order_id)
    except TicketNotFound:
        raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
    async with _catalogue_of_bill(ctx, order):
        order = await _bill_errors(lambda: bills.cancel_sent_line(
            ctx.session, business_id=ctx.business_id, order=order, uid=uid, quantity=payload.quantity,
            reason=payload.reason, expected_rev=payload.rev, staff_id=ctx.staff_id,
        ))
        return (await _active_views(ctx.session, [order]))[0]


async def receipt_view(session, business_id: uuid.UUID, order_id: uuid.UUID) -> ReceiptOut:
    """What gets printed (browser print, M4-T2): every line with its size and
    modifiers as sold, payments, totals. Voided orders print with their
    reversing lines so the paper says what happened.

    Shared by the till and the owner's dashboard (M15-T11): the owner deciding
    whether to void a sale must be looking at exactly what the cashier printed,
    so there is one shaping function and not two that can drift."""
    try:
        data = await load_receipt(session, business_id=business_id, order_id=order_id)
    except OrderNotFound:
        raise HTTPException(status_code=404, detail="Transaksi tidak ditemukan")
    from app.services.points import points_of_order
    from app.services.pricing import pricing_config

    business = await session.get(Business, business_id)
    config = await pricing_config(session, business_id)
    order = data["order"]
    tax_inclusive, tax_rate = tax_terms(order, config)
    earned, redeemed = await points_of_order(session, order.id)
    from app.models import Promo
    from app.services.promos import applications_of_order

    from app.models import Voucher
    from app.services.vouchers import redemptions_of_order

    voucher_code = None
    for red in await redemptions_of_order(session, order.id):
        if red.amount > 0:
            v = await session.get(Voucher, red.voucher_id)
            voucher_code = v.code if v else None
    promo_names: list[str] = []
    for app_ in await applications_of_order(session, order.id):
        pr = await session.get(Promo, app_.promo_id)
        if pr is not None and pr.name not in promo_names:
            promo_names.append(pr.name)
    return ReceiptOut(
        order_id=order.id,
        number=order_number(order.id),
        business_name=business.name if business else "",
        staff_name=data["staff_name"],
        customer_name=data.get("customer_name"),
        points_earned=earned,
        points_redeemed=redeemed,
        status=order.status,
        order_type=order.order_type,
        table_label=order.table_label,
        delivery_address=order.delivery_address,
        delivery_fee=order.delivery_fee,
        sold_at=order.sold_at,
        lines=[
            ReceiptLineOut(
                name=entry["item_name"], variant=entry["variant_name"], size=entry.get("size"), quantity=entry["line"].quantity,
                unit_price=entry["line"].unit_price, line_total=entry["line"].line_total,
                modifiers=[LineModifierOut(name=m.name, price_delta=m.price_delta) for m in entry["modifiers"]],
                notes=entry["line"].notes,
            )
            for entry in data["lines"]
        ],
        subtotal=order.subtotal,
        discount_total=order.discount_total,
        promo_total=order.promo_total,
        promo_names=promo_names,
        voucher_total=order.voucher_total,
        voucher_code=voucher_code,
        service_charge=order.service_charge,
        tax_total=order.tax_total,
        tax_inclusive=tax_inclusive,
        tax_label=config.tax_label,
        tax_rate=tax_rate,
        rounding=order.rounding,
        total=order.total,
        payments=[PaymentOut(id=p.id, method=p.method, amount=p.amount, reference=p.reference, tendered=p.tendered) for p in data["payments"]],
        business_address=business.address if business else None,
        business_phone=business.contact_phone if business else None,
        business_instagram=business.instagram if business else None,
        business_logo=bool(business and business.receipt_logo),
        receipt_footer=business.receipt_footer if business else None,
        language_preference=(business.language_preference if business else "id") or "id",
        timezone=business.timezone if business else None,
        parent_number=order_number(order.parent_order_id) if order.parent_order_id else None,
        order_no=service_label(order), service_date=order.service_date, batch_no=order.batch_no or 0,
        external_ref=order.external_ref,
    )


@router.get("/orders/{order_id}/receipt", response_model=ReceiptOut)
async def pos_receipt(order_id: uuid.UUID, ctx: PosCtx):
    return await receipt_view(ctx.session, ctx.business_id, order_id)


@router.get("/orders", response_model=OrdersPage)
async def pos_recent_orders(
    ctx: PosCtx,
    q: str = Query(default="", max_length=40),
    limit: int = Query(default=40, ge=1, le=100),
):
    """Today's sales, newest first — the list a cashier opens to find the one
    they rang up wrong (M15-T11). "Today" is the business day (M15-T4), so a
    23:50 sale is still findable at 00:15 without scrolling into yesterday.

    Anything older is the owner's job on the dashboard, because a mistake found
    after the shift closed is a different conversation from one found while the
    customer is still standing there."""
    business = await ctx.session.get(Business, ctx.business_id)
    since, until, _ = period_range("today", business.timezone, day_start_hour=business.day_start_hour)
    rows, total = await list_orders(ctx.session, since=since, until=until, q=q, limit=limit)
    return OrdersPage(total=total, rows=[OrderSummaryOut(**vars(r)) for r in rows])


@router.post("/once/{ref}/end", response_model=SaveEndOut)
async def pos_end_save(ctx: PosCtx, ref: str = Path(pattern=REF_PATTERN)):
    """The page never heard back about a save: was it stored, and when? After
    this the reference is over (core/once.py)."""
    return await end_ref(ctx, ref)


@router.get("/orders/by-ref/{client_ref}", response_model=SubmissionOut | None)
async def pos_submission(ctx: PosCtx, client_ref: str = Path(min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")):
    """Did this submission arrive? (kasir-5) The till asks before it empties an
    order whose payment got no answer, so nobody rings up a paid order again.
    Reads only; null means there is no such order. A copy of the submission
    still being handled is waited for, not missed (`find_by_client_ref`)."""
    from app.services.tickets import find_by_client_ref

    return _submission(await find_by_client_ref(ctx.session, ctx.business_id, client_ref))


@router.post("/orders/by-ref/{client_ref}/end", response_model=SubmissionOut | None)
async def pos_end_submission(ctx: PosCtx, client_ref: str = Path(pattern=REF_PATTERN)):
    """The same question, and the end of this reference (core/once.py): when the
    till says that a payment did not arrive, no late copy of it is stored any
    more. A payment on an open bill is found on that bill, not here."""
    from app.services.tickets import find_by_client_ref

    order = await find_by_client_ref(ctx.session, ctx.business_id, client_ref)
    await end_order_ref(ctx, client_ref)
    return _submission(order)


def _submission(order: Order | None) -> SubmissionOut | None:
    if order is None:
        return None
    return SubmissionOut(
        id=order.id, order_no=service_label(order), batch_no=order.batch_no or 0, order_type=order.order_type,
        table_label=order.table_label, status=order.status, total=order.total,
    )


_STATUS_ID = {"voided": "sudah dibatalkan", "refunded": "sudah dikembalikan", "open": "masih terbuka"}


def _reversal_out(rev: Reversal) -> ReversalOut:
    return ReversalOut(
        order_id=rev.order.id,
        status=rev.order.status,
        reversing_lines=[
            ReversalLineOut(
                id=l.id, item_id=l.item_id, quantity=l.quantity, line_total=l.line_total,
                stock_after=rev.restocked.get(l.item_id),
            )
            for l in rev.reversing_lines
        ],
        reversing_payments=[
            PaymentOut(id=p.id, method=p.method, amount=p.amount, reference=p.reference) for p in rev.reversing_payments
        ],
    )


async def run_reversal(ctx, order_id: uuid.UUID, fn, path: str, *, channel: str = "pos", **kwargs) -> ReversalOut:
    """One reversal path for both surfaces (M15-T11). The till and the owner's
    dashboard differ only in `channel` and in which staff id is doing the
    asking; the guard, the error text and the audit row are identical, because
    a void done from the office must not be a different kind of void."""
    start = time.perf_counter()
    try:
        rev = await fn(ctx.session, business_id=ctx.business_id, order_id=order_id, staff_id=ctx.staff_id, **kwargs)
    except ManagerPinThrottled as exc:
        raise HTTPException(status_code=429, detail=_cooldown_message(exc.cooldown))
    except ManagerPinRejected:
        raise HTTPException(status_code=403, detail="PIN manajer salah — minta pemilik atau manajer untuk memasukkan PIN-nya")
    except OrderNotFound:
        raise HTTPException(status_code=404, detail="Transaksi tidak ditemukan")
    except OrderNotReversible as exc:
        raise HTTPException(
            status_code=409, detail=f"Transaksi ini {_STATUS_ID.get(exc.status, exc.status)} — tidak bisa dibalik lagi"
        )
    ctx.session.add(
        RequestLog(
            business_id=ctx.business_id, channel=channel, path=path,
            latency_ms=int((time.perf_counter() - start) * 1000), status="ok",
        )
    )
    return _reversal_out(rev)


@router.post("/orders/{order_id}/void", response_model=ReversalOut)
@sets
async def pos_void_order(order_id: uuid.UUID, payload: ReversalIn, ctx: PosCtx):
    """Manager-PIN gated. Writes reversing lines, payments and stock movements;
    the original order stays readable in full (M3-T4)."""
    return await run_reversal(
        ctx, order_id, void_order, "/pos/orders/{id}/void", manager_pin=payload.manager_pin, note=payload.note,
    )


@router.post("/orders/{order_id}/refund", response_model=ReversalOut)
@sets
async def pos_refund_order(order_id: uuid.UUID, payload: RefundIn, ctx: PosCtx):
    """Manager-PIN gated. Like void, but `restock=false` keeps stock down when
    the goods are not coming back."""
    return await run_reversal(
        ctx, order_id, refund_order, "/pos/orders/{id}/refund",
        manager_pin=payload.manager_pin, note=payload.note, restock=payload.restock,
    )


# ── Customers at the till (M8-T1) ──────────────────────────────────────────

_CUSTOMER_ERRORS = {
    "name": (422, "Nama pelanggan tidak boleh kosong"),
    "phone": (422, "Nomor HP tidak valid — pakai 8–15 angka"),
    "duplicate_phone": (409, "Nomor HP ini sudah terdaftar atas pelanggan lain"),
    "not_found": (404, "Pelanggan tidak ditemukan atau sudah tidak aktif"),
}
_VOUCHER_ERRORS = {
    "not_found": "Kode voucher tidak dikenali",
    "inactive": "Voucher ini sudah dinonaktifkan",
    "not_started": "Voucher ini belum berlaku",
    "expired": "Voucher ini sudah kedaluwarsa",
    "used_up": "Voucher ini sudah terpakai",
    "min_spend_not_met": "Voucher ini berlaku untuk belanja minimal Rp {}",
}


def _voucher_message(exc) -> str:
    template = _VOUCHER_ERRORS.get(exc.code, "Voucher tidak bisa dipakai")
    try:
        return template.format(f"{Decimal(exc.detail):,.0f}".replace(",", ".")) if exc.detail else template
    except Exception:
        return template


_POINTS_ERRORS = {
    "inactive": "Program poin belum aktif — nyalakan di dashboard",
    "customer": "Bayar pakai poin perlu pelanggan terdaftar",
    "whole": "Nilai poin harus kelipatan nilai satu poin",
    "min": "Minimal tukar {} poin",
    "points": "Jumlah poin harus lebih dari nol",
    "delta": "Perubahan poin tidak boleh nol",
}


async def _pos_customer_out(ctx, view: dict) -> PosCustomerOut:
    from app.services.points import loyalty_config, rupiah_for_points

    cfg = await loyalty_config(ctx.session, ctx.business_id)
    balance = int(view.get("points_balance") or 0)
    return PosCustomerOut(**view, points_value=rupiah_for_points(balance, cfg) if cfg.is_active else Decimal(0))


@router.get("/loyalty", response_model=PosLoyaltyOut)
async def pos_loyalty(ctx: PosCtx):
    """The points programme, so the kiosk knows whether to offer "pakai poin" (M8-T2)."""
    from app.services.points import loyalty_config

    cfg = await loyalty_config(ctx.session, ctx.business_id)
    return PosLoyaltyOut(is_active=cfg.is_active, rupiah_per_point=cfg.rupiah_per_point, point_value=cfg.point_value,
                         min_redeem_points=cfg.min_redeem_points)


@router.get("/customers", response_model=list[PosCustomerOut])
async def pos_search_customers(ctx: PosCtx, q: str = Query(default="", max_length=60), id: uuid.UUID | None = None):
    """Find a customer by name or phone to attach to the order (M8-T1). With
    `id` only that one: the till reloaded in the middle of their payment."""
    from app.services.customers import customer_views, search_customers

    if id is not None:
        rows = (await ctx.session.execute(select(Customer).where(Customer.id == id, Customer.is_active.is_(True)))).scalars().all()
    else:
        rows = await search_customers(ctx.session, q, limit=10)
    return [await _pos_customer_out(ctx, v) for v in await customer_views(ctx.session, rows)]


@router.post("/customers", response_model=PosCustomerOut, status_code=201)
async def pos_add_customer(payload: PosCustomerIn, ctx: PosCtx):
    """Quick add from the kiosk. A phone that already belongs to someone is a
    409 with their name, not a second record."""
    from app.services.customers import CustomerInvalid, create_customer, customer_view

    try:
        row = await create_customer(ctx.session, ctx.business_id, name=payload.name, phone=payload.phone)
    except CustomerInvalid as exc:
        status, detail = _CUSTOMER_ERRORS[exc.code]
        raise HTTPException(status_code=status, detail=detail)
    return await _pos_customer_out(ctx, await customer_view(ctx.session, row))


# ── Shifts (M7-T1) ──────────────────────────────────────────────────────────

_SHIFT_ERRORS = {
    "already_open": (409, "Shift kamu belum ditutup — tutup dulu sebelum buka yang baru"),
    "float": (422, "Modal awal tidak boleh negatif"),
    "not_open": (409, "Belum ada shift yang terbuka"),
    "closed": (409, "Shift ini sudah ditutup"),
    "counted": (422, "Uang yang dihitung tidak boleh negatif"),
}


@router.get("/shift", response_model=ShiftOut | None)
async def pos_current_shift(ctx: PosCtx):
    """The cashier's open shift with its live cash expectation, or null."""
    from app.services.shifts import current_shift, shift_view

    shift = await current_shift(ctx.session, ctx.staff_id)
    return ShiftOut(**await shift_view(ctx.session, shift)) if shift else None


@router.post("/shift/open", response_model=ShiftOut, status_code=201)
@sets
async def pos_open_shift(payload: ShiftOpenIn, ctx: PosCtx):
    from app.services.shifts import ShiftInvalid, open_shift, shift_view

    try:
        shift = await open_shift(ctx.session, ctx.business_id, staff_id=ctx.staff_id, opening_float=payload.opening_float)
    except ShiftInvalid as exc:
        status, detail = _SHIFT_ERRORS[exc.code]
        raise HTTPException(status_code=status, detail=detail)
    return ShiftOut(**await shift_view(ctx.session, shift))


@router.post("/shift/close", response_model=ShiftOut)
@sets
async def pos_close_shift(payload: ShiftCloseIn, ctx: PosCtx):
    """Close the cashier's open shift: expected, counted and variance are written once."""
    from app.services.shifts import ShiftInvalid, close_shift, current_shift, shift_view

    shift = await current_shift(ctx.session, ctx.staff_id)
    if shift is None:
        status, detail = _SHIFT_ERRORS["not_open"]
        raise HTTPException(status_code=status, detail=detail)
    if payload.shift_id is not None and payload.shift_id != shift.id:
        status, detail = _SHIFT_ERRORS["closed"]
        raise HTTPException(status_code=status, detail=detail)
    try:
        shift = await close_shift(ctx.session, shift, counted_cash=payload.counted_cash, closed_by=ctx.staff_id, notes=payload.notes)
    except ShiftInvalid as exc:
        status, detail = _SHIFT_ERRORS[exc.code]
        raise HTTPException(status_code=status, detail=detail)
    return ShiftOut(**await shift_view(ctx.session, shift))


# ── Cash in and out (M7-T2) ─────────────────────────────────────────────────

_CASH_ERRORS = {
    "kind": (422, "Jenis kas tidak dikenali"),
    "via": (422, "Sumber atau tujuan uang tidak dikenali"),
    "amount": (422, "Jumlah tidak boleh nol atau negatif"),
    "reason": (422, "Alasan tidak boleh kosong"),
    "supplier": (404, "Supplier tidak ditemukan"),
}


@router.get("/suppliers", response_model=list[PosSupplierOut])
async def pos_suppliers(ctx: PosCtx):
    """Names to pick from when paying a supplier from the drawer."""
    from app.models import Supplier

    rows = (await ctx.session.execute(select(Supplier).where(Supplier.is_active.is_(True)).order_by(Supplier.name))).scalars().all()
    return [PosSupplierOut.model_validate(r) for r in rows]


@router.post("/cash", response_model=CashMovementOut, status_code=201)
async def pos_record_cash(payload: CashMovementIn, ctx: PosCtx):
    """Cash in, petty cash out, supplier paid, bank drop — posted to the ledger
    and stamped with the cashier's open shift."""
    from app.services.cash import CashInvalid, cash_movement_view, record_cash_movement

    from app.services.cash import KINDS, through_the_drawer

    if payload.kind in KINDS and through_the_drawer(payload.kind, payload.via or KINDS[payload.kind][2]):
        await require_open_shift(ctx)   # till-4: the drawer is only counted inside a shift
    if payload.kind == "supplier_payment" and payload.supplier_id is None:
        # till-2: nothing chosen is a form left incomplete, not an unknown supplier.
        raise HTTPException(status_code=422, detail="Supplier belum dipilih — pilih supplier yang dibayar dulu")
    try:
        row = await record_cash_movement(
            ctx.session, ctx.business_id, kind=payload.kind, amount=payload.amount, reason=payload.reason,
            staff_id=ctx.staff_id, via=payload.via, category=payload.category, supplier_id=payload.supplier_id,
        )
    except CashInvalid as exc:
        status, detail = _CASH_ERRORS[exc.code]
        raise HTTPException(status_code=status, detail=detail)
    return CashMovementOut(**await cash_movement_view(ctx.session, row))


@router.get("/cash", response_model=list[CashMovementOut])
async def pos_cash_movements(ctx: PosCtx):
    """This cashier's open shift's movements, newest first (empty without a shift)."""
    from app.services.cash import cash_movement_views, list_cash_movements
    from app.services.shifts import current_shift

    shift = await current_shift(ctx.session, ctx.staff_id)
    if shift is None:
        return []
    return [CashMovementOut(**m) for m in await cash_movement_views(ctx.session, await list_cash_movements(ctx.session, shift_id=shift.id))]


# ── Kitchen display (M11-T2) ─────────────────────────────────────────────────
#
# Every paid order and every send of a table's bill is a kitchen ticket; the
# board is what is not yet bumped.
# State changes append to kitchen_events and only move forward.


def _kitchen_out(t) -> KitchenTicketOut:
    return KitchenTicketOut(
        order_id=t.order_id, code=t.code, source=t.source, order_type=t.order_type, table_label=t.table_label,
        guest_name=t.guest_name, note=t.note, delivery_address=t.delivery_address,
        sold_at=t.sold_at, state=t.state, state_since=t.state_since, parent_code=t.parent_code,
        order_no=t.order_no, batch_no=t.batch_no,
        status=t.status, reversal_reason=t.reversal_reason, reversed_by=t.reversed_by, reversed_at=t.reversed_at,
        state_by=t.state_by, paid=t.paid, bill_id=t.bill_id, item_only=t.item_only,
        lines=[
            KitchenLineOut(name=l.name, quantity=l.quantity, modifiers=l.modifiers, notes=l.notes, line_id=l.line_id,
                           item_name=l.item_name, size=l.size, done=l.done)
            for l in t.lines
        ],
    )


@router.get("/kitchen", response_model=list[KitchenTicketOut])
async def pos_kitchen(ctx: PosCtx):
    from app.services.kitchen import board

    return [_kitchen_out(t) for t in await board(ctx.session)]


@router.get("/kitchen/board", response_model=KitchenBoardOut)
async def pos_kitchen_board(ctx: PosCtx):
    """The kitchen screen in one read (svc-4): open tickets oldest first, paid
    orders reversed before handover, and what left the pass recently."""
    from datetime import datetime, timezone

    from app.services.kitchen import screen

    now = datetime.now(timezone.utc)
    business = await ctx.session.get(Business, ctx.business_id)
    tickets, cancellations, history = await screen(ctx.session, now=now)
    return KitchenBoardOut(
        server_time=now,
        language_preference=(business.language_preference if business else "id") or "id",
        timezone=business.timezone if business else None,
        tickets=[_kitchen_out(t) for t in tickets],
        cancellations=[_kitchen_out(t) for t in cancellations],
        history=[_kitchen_out(t) for t in history],
    )


def _kitchen_error(exc) -> HTTPException:
    from app.services.kitchen import STATE_LABEL_ID

    label = lambda s: STATE_LABEL_ID.get(s or "", s)  # noqa: E731
    if exc.code == "not_found":
        return HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
    if exc.code == "line_not_found":
        return HTTPException(status_code=404, detail="Item pesanan tidak ditemukan")
    if exc.code == "not_paid":
        return HTTPException(status_code=409, detail="Pesanan ini belum dibayar dan belum dikirim ke dapur")
    if exc.code == "cancelled":
        return HTTPException(status_code=409, detail="Pesanan ini sudah dibatalkan, jangan dibuat lagi")
    if exc.code == "line_cancelled":
        return HTTPException(status_code=409, detail="Item ini sudah dibatalkan, jangan dibuat lagi")
    if exc.code == "conflict":
        return HTTPException(status_code=409, detail=f"Pesanan ini sudah {label(exc.current)} dari perangkat lain — layar sudah diperbarui")
    if exc.code == "lines_pending":
        return HTTPException(status_code=409, detail=f"Masih ada {exc.pending} item belum selesai — tandai semua item dulu")
    if exc.code == "closed":
        return HTTPException(status_code=409, detail=f"Pesanan sudah {label(exc.current)} — item tidak bisa diubah lagi")
    return HTTPException(
        status_code=409,
        detail=f"Pesanan sudah {label(exc.current)} — tidak bisa diubah ke {label(exc.wanted)}",
    )


@router.post("/kitchen/{order_id}/state", response_model=KitchenTicketOut)
@sets
async def pos_kitchen_state(order_id: uuid.UUID, payload: KitchenStateIn, ctx: PosCtx):
    from app.services.kitchen import KitchenInvalid, set_state

    try:
        t = await set_state(ctx.session, business_id=ctx.business_id, order_id=order_id, state=payload.state,
                            staff_id=ctx.staff_id, expected=payload.expected)
    except KitchenInvalid as exc:
        raise _kitchen_error(exc)
    return _kitchen_out(t)


@router.post("/kitchen/{order_id}/lines/{line_id}", response_model=KitchenTicketOut)
@sets
async def pos_kitchen_line(order_id: uuid.UUID, line_id: uuid.UUID, payload: KitchenLineIn, ctx: PosCtx):
    """Tick or untick one line of a paid ticket (svc-4)."""
    from app.services.kitchen import KitchenInvalid, set_line_done

    try:
        t = await set_line_done(ctx.session, business_id=ctx.business_id, order_id=order_id, line_id=line_id,
                                done=payload.done, staff_id=ctx.staff_id)
    except KitchenInvalid as exc:
        raise _kitchen_error(exc)
    return _kitchen_out(t)
