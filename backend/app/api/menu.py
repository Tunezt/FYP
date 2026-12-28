"""QR e-menu endpoints (roadmap M11-T1).

Public, keyed by the menu token baked into the QR code on the table — the same
shape as the POS pairing token: one business, long-lived, stateless, and it
grants exactly three things: read the menu, place a ticket, watch that ticket.
No stock figures, no costs, no other business's anything (the tenant session
pins the row-level policies to the token's business).

A placed ticket is an `open` row in `orders`; the till sees it in its queue
(`GET /pos/tickets`) and settles it there.
"""
import secrets
import uuid
from decimal import Decimal

import jwt as pyjwt
from fastapi import APIRouter, HTTPException, Path
from sqlalchemy import select

from app.core.db import tenant_session
from app.core.once import REF_PATTERN
from app.core.security import decode_token
from app.models import Business, Item, ItemVariant, Order
from app.schemas.menu import (
    BonusOut, GuestAddIn, MenuItemOut, MenuOut, MenuQuoteIn, MenuQuoteLineOut, MenuQuoteOut, MenuVariantOut, TicketIn, TicketLineOut, TicketOut,
)
from app.schemas.pos import PosModifierGroupOut, PosModifierOut
from app.services.billing import free_lines, item_promos, tax_terms
from app.services.free_items import SoldOutSince
from app.services.orders import ChoiceMissing, ItemNotFound, ModifierSelectionInvalid, OrderLineSpec, VariantNotFound
from app.services.pricing import PricingConfig, PricingInvalid
from app.services.service_numbers import service_label
from app.services.tickets import (
    QueueFull, QuoteMoved, TicketNotFound, TicketUnavailable, add_guest_lines, find_guest_submission, get_open_order, guest_ref, key_ref_for,
    place_or_join, ticket_code,
)

router = APIRouter(prefix="/menu", tags=["menu"])


def _menu_business_id(menu_token: str) -> uuid.UUID:
    try:
        claims = decode_token(menu_token)
    except pyjwt.PyJWTError:
        raise HTTPException(status_code=401, detail="Tautan menu tidak berlaku — pindai ulang kode QR di meja ya")
    if claims.get("scope") != "menu":
        raise HTTPException(status_code=401, detail="Tautan menu tidak dikenali")
    return uuid.UUID(claims["business_id"])


def _stage(order: Order, viewer_ref: str | None) -> str:
    """What the guest may be told (bill-2). A dine-in bill is sent before it
    is paid; anything else is paid at the counter first."""
    if order.status in ("voided", "refunded"):
        return "cancelled"
    if order.status != "open":
        return "paid"
    from app.services.bills import table_key

    if order.order_type != "dine_in" or table_key(order.table_label) is None:
        return "pay"
    lines = (order.cart or {}).get("lines", [])
    theirs = [l for l in lines if viewer_ref is None or l.get("guest_ref") == viewer_ref] or lines
    return "waiting" if any(not l.get("sent_batch") for l in theirs) else "sent"


def _line_rounds(cart: dict) -> list[int]:
    """Return the 1-based ordering round for every line in `cart["lines"]`.
    New orders stamp `round` explicitly; older carts infer it from `sent_batch`
    or `guest_adds` so second-round items are always distinguished cleanly."""
    lines = cart.get("lines", [])
    if not lines:
        return []
    rounds = [int(l["round"]) if l.get("round") else 0 for l in lines]
    if all(r > 0 for r in rounds):
        return rounds
    for idx, l in enumerate(lines):
        if rounds[idx] == 0 and l.get("sent_batch"):
            rounds[idx] = int(l["sent_batch"])
    if any(r > 0 for r in rounds) and any(r == 0 for r in rounds):
        nxt = max(rounds) + 1
        return [r if r > 0 else nxt for r in rounds]
    adds = cart.get("guest_adds", [])
    if adds and all(r == 0 for r in rounds):
        cursor = len(lines)
        for add_idx in range(len(adds) - 1, -1, -1):
            cnt = int(adds[add_idx].get("lines") or 0)
            if cnt <= 0:
                continue
            start = max(0, cursor - cnt)
            for idx in range(start, cursor):
                rounds[idx] = add_idx + 2
            cursor = start
    return [r if r > 0 else 1 for r in rounds]


def bonus_out(cart: dict, which: str = "bonus") -> list[BonusOut]:
    """The free items on a cart, or (`which="bonus_out"`) the ones that are sold out."""
    return [
        BonusOut(item_id=uuid.UUID(b["item_id"]), name=b["item_name"], size=b.get("variant_name"), quantity=b["quantity"],
                 unit_price=b["unit_price"], promo_name=b["promo_name"])
        for b in cart.get(which, [])
    ]


def ticket_out(order: Order, model=TicketOut, kitchen_state: str | None = None, *, private: bool = True,
               with_key: bool | str = False, viewer_ref: str | None = None, config=None) -> TicketOut:
    """`private=False` is the view for someone holding only the order id
    (svc-5): the status, the items and the total, but not who ordered, where
    they sit, or their notes. `with_key` hands this phone its key, once;
    `viewer_ref` marks which lines are the asking phone's (bill-2)."""
    cart = order.cart or {"lines": []}
    key = with_key if isinstance(with_key, str) else (cart.get("access_key") if with_key else None)
    rounds = _line_rounds(cart)
    config = config or PricingConfig()
    # An unpaid order is taxed by today's settings; a paid one keeps what it was charged.
    tax_inclusive, tax_rate = (config.tax_inclusive, config.tax_rate) if order.status == "open" else tax_terms(order, config)
    return model(
        bonus=bonus_out(cart), bonus_out=bonus_out(cart, "bonus_out"), discount_total=order.discount_total or 0, promo_total=order.promo_total or 0,
        voucher_total=order.voucher_total or 0,
        access_key=key,
        # svc-5: the cashier changed it; sends and guests adding more do not count
        revised=bool(cart.get("revisions")),
        stage=_stage(order, viewer_ref),
        can_add=viewer_ref is not None and order.status == "open",
        # Cancelling before payment writes "cancelled" on the cart; undoing a paid sale never does.
        was_paid=order.status != "open" and "cancelled" not in cart,
        kitchen_state=kitchen_state,
        id=order.id,
        code=ticket_code(order.id),
        status=order.status,
        order_type=order.order_type,
        table_label=order.table_label if private or viewer_ref is not None else None,   # a phone at the table knows its table
        guest_name=order.guest_name if private else None,
        guest_phone=order.guest_phone if private else None,
        note=cart.get("note") if private else None,
        placed_at=order.created_at,
        closed_at=None if order.status == "open" else (cart.get("cancelled") or {}).get("at") or order.sold_at,
        lines=[
            TicketLineOut(
                item_id=uuid.UUID(l["item_id"]),
                name=f"{l['item_name']} · {l['variant_name']}" if l.get("variant_name") else l["item_name"],
                modifiers=list(l.get("modifier_names", [])),
                quantity=l["quantity"], unit_price=l["unit_price"], line_total=l["line_total"],
                notes=l.get("notes") if private else None,
                variant_id=uuid.UUID(l["variant_id"]) if l.get("variant_id") else None,
                size=l.get("variant_name"),
                modifier_ids=[uuid.UUID(m) for m in l.get("modifier_ids", [])],
                mine=viewer_ref is not None and l.get("guest_ref") == viewer_ref,
                sent=bool(l.get("sent_batch")),
                round=line_round,
                sent_batch=int(l["sent_batch"]) if l.get("sent_batch") else None,
                line_discount=l.get("line_discount") or 0, promo_discount=l.get("promo_discount") or 0,
            )
            for l, line_round in zip(cart["lines"], rounds)
        ],
        subtotal=order.subtotal, service_charge=order.service_charge, tax_total=order.tax_total,
        tax_label=config.tax_label, tax_rate=tax_rate, tax_inclusive=tax_inclusive,
        rounding=order.rounding, total=order.total,
        is_estimate=order.status == "open",
        receipt_code=order.receipt_code if order.status == "completed" and (private or viewer_ref is not None) else None,
        order_no=service_label(order),
        batch_no=order.batch_no or 0,
    )


@router.get("/{menu_token}", response_model=MenuOut)
async def menu(menu_token: str):
    """The menu as the guest sees it. `available` is the only thing stock decides."""
    business_id = _menu_business_id(menu_token)
    async with tenant_session(business_id) as session:
        business = await session.get(Business, business_id)
        if business is None:
            raise HTTPException(status_code=404, detail="Usaha tidak ditemukan")
        # The same rule as the till: an item without a selling price is an
        # ingredient (beans, sugar, milk), not something a guest orders.
        items = (await session.execute(select(Item).where(Item.sell_price > 0).order_by(Item.name))).scalars().all()
        variants = (await session.execute(
            select(ItemVariant).where(ItemVariant.is_active.is_(True))
            .order_by(ItemVariant.is_default.desc(), ItemVariant.sell_price, ItemVariant.name)
        )).scalars().all()
        by_item: dict[uuid.UUID, list[ItemVariant]] = {}
        for v in variants:
            by_item.setdefault(v.item_id, []).append(v)
        from app.services.catalog import modifier_catalog
        from app.services.free_items import Shelf

        groups_by_item = await modifier_catalog(session)
        shelf = await Shelf.look(session)
        promos = await item_promos(session, business_id, shelf)
        return MenuOut(
            business_name=business.name,
            language_preference=business.language_preference or "id",
            timezone=business.timezone,
            items=[
                MenuItemOut(
                    id=i.id, name=i.name, unit=i.unit, sell_price=i.sell_price,
                    available=await shelf.on_the_menu(i.id),
                    made_to_order=shelf.made_to_order(i.id),
                    menu_category=i.menu_category,
                    promos=promos.names(i.id), free_out=promos.free_out(i.id), promo_price=promos.price(i.id, i.sell_price),
                    variants=[MenuVariantOut(id=v.id, name=v.name, sell_price=v.sell_price, is_default=v.is_default,
                                             available=await shelf.is_there(i.id, v.id)) for v in by_item.get(i.id, [])],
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
            ],
        )


@router.post("/{menu_token}/orders", response_model=TicketOut, status_code=201)
async def place(menu_token: str, payload: TicketIn):
    """The guest orders. Writes one open row in the till's own order table."""
    business_id = _menu_business_id(menu_token)
    async with tenant_session(business_id) as session:
        try:
            # A dine-in guest at a table with an open bill joins it (bill-2).
            # Shown one total and asked another: refused, nothing written, and
            # the phone re-quotes with the guest's cart intact.
            ticket, key = await place_or_join(
                session,
                business_id=business_id,
                lines=_specs(payload.lines),
                order_type=payload.order_type, table_label=payload.table_label,
                guest_name=payload.guest_name, guest_phone=payload.guest_phone, note=payload.note,
                client_ref=payload.client_ref, expected_total=payload.expected_total,
                expected_free=_shown(payload.expected_free),
            )
        except SoldOutSince as exc:
            raise HTTPException(status_code=409, detail=_sold_out_since(exc))
        except PricingInvalid:
            raise HTTPException(status_code=422, detail=_CANNOT_PRICE)
        except QuoteMoved as exc:
            raise HTTPException(status_code=409, detail=_moved(exc, payload.whole_bill))
        except QueueFull:
            raise HTTPException(status_code=429, detail="Antrean pesanan sedang penuh — silakan pesan langsung ke kasir ya")
        except ItemNotFound:
            raise HTTPException(status_code=404, detail="Menu tidak ditemukan — coba muat ulang halaman")
        except VariantNotFound:
            raise HTTPException(status_code=404, detail="Ukuran menu tidak ditemukan atau sudah tidak tersedia")
        except ChoiceMissing as exc:
            from app.api.pos import choice_missing_message

            raise HTTPException(status_code=422, detail=choice_missing_message(exc))
        except ModifierSelectionInvalid as exc:
            messages = {
                "unknown": "Pilihan tambahan tidak dikenali atau sudah tidak tersedia",
                "required": f"Pilihan '{exc.group_name}' wajib diisi",
                "single": f"Pilihan '{exc.group_name}' hanya boleh satu",
                "max": f"Pilihan '{exc.group_name}' melebihi batas maksimal",
            }
            raise HTTPException(status_code=422, detail=messages[exc.code])
        except TicketUnavailable as exc:
            raise HTTPException(status_code=409, detail=_unavailable(exc))
        from app.services.pricing import pricing_config

        config = await pricing_config(session, business_id)
        ref = guest_ref(key) if key else None
        return ticket_out(ticket, with_key=key or False, viewer_ref=ref, private=ref is not None and key == (ticket.cart or {}).get("access_key"), config=config)


@router.get("/{menu_token}/sent/{client_ref}", response_model=TicketOut | None)
async def sent(menu_token: str, client_ref: str = Path(pattern=REF_PATTERN)):
    """Did this phone's order arrive? It asks after a lost answer, before it
    sends anything else. Knowing the reference is the proof that it is this
    phone's, exactly as when it sends the order again. Null: it never came."""
    from app.services.pricing import pricing_config

    business_id = _menu_business_id(menu_token)
    async with tenant_session(business_id) as session:
        found = await find_guest_submission(session, business_id, client_ref)
        if found is None:
            return None
        ticket, key = found
        config = await pricing_config(session, business_id)
        return ticket_out(ticket, with_key=key or False, viewer_ref=guest_ref(key) if key else None,
                          private=key is not None and key == (ticket.cart or {}).get("access_key"), config=config)


@router.get("/{menu_token}/orders/{order_id}", response_model=TicketOut)
async def watch(menu_token: str, order_id: uuid.UUID, key: str | None = None):
    """The guest's own ticket: still waiting, paid, or cancelled. Personal
    details only with the key the placing phone was given (svc-5)."""
    from app.services.pricing import pricing_config

    business_id = _menu_business_id(menu_token)
    async with tenant_session(business_id) as session:
        try:
            ticket = await get_open_order(session, order_id)
        except TicketNotFound:
            raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
        ref = key_ref_for(ticket, key)
        if ticket.source != "menu" and ref is None:
            # A bill the cashier opened is only visible to a phone that joined it.
            raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
        kitchen_state = None
        if ticket.status == "completed":
            from app.services.kitchen import current_state

            kitchen_state, _since = await current_state(session, ticket.id)
        config = await pricing_config(session, business_id)
        stored = (ticket.cart or {}).get("access_key")
        private = bool(stored) and bool(key) and secrets.compare_digest(stored, key)
        return ticket_out(ticket, kitchen_state=kitchen_state, private=private, viewer_ref=ref, config=config)


@router.post("/{menu_token}/orders/{order_id}/lines", response_model=TicketOut)
async def add_more(menu_token: str, order_id: uuid.UUID, payload: GuestAddIn):
    """A guest orders another round onto their open bill (bill-2). The items
    wait for the cashier to send them, like everything else on the bill."""
    from app.services.orders import TicketNotOpen
    from app.services.pricing import pricing_config
    from app.services.tickets import find_by_client_ref

    business_id = _menu_business_id(menu_token)
    async with tenant_session(business_id) as session:
        try:
            await find_by_client_ref(session, business_id, payload.client_ref)   # serialises a retried tap
            ticket = await get_open_order(session, order_id)
            ref = key_ref_for(ticket, payload.key)
            if ref is None:
                raise TicketNotFound()
            if payload.client_ref and any(a.get("client_ref") == payload.client_ref for a in (ticket.cart or {}).get("guest_adds", [])):
                config = await pricing_config(session, business_id)
                return ticket_out(ticket, viewer_ref=ref, private=(ticket.cart or {}).get("access_key") == payload.key, config=config)
            from app.services.tickets import MAX_OPEN_TICKETS, guest_backlog

            if await guest_backlog(session) >= MAX_OPEN_TICKETS:
                raise QueueFull()
            ticket, _key = await add_guest_lines(
                session, business_id=business_id, order=ticket, lines=_specs(payload.lines), key=payload.key,
                note=payload.note, client_ref=payload.client_ref, expected_total=payload.expected_total,
                expected_free=_shown(payload.expected_free),
            )
        except SoldOutSince as exc:
            raise HTTPException(status_code=409, detail=_sold_out_since(exc))
        except PricingInvalid:
            raise HTTPException(status_code=422, detail=_CANNOT_PRICE)
        except TicketNotFound:
            raise HTTPException(status_code=404, detail="Pesanan tidak ditemukan")
        except TicketNotOpen as exc:
            raise HTTPException(status_code=409, detail=_CLOSED_FOR_GUEST.get(exc.status, "Pesanan ini sudah selesai — pesan lagi dari menu ya"))
        except QuoteMoved as exc:
            raise HTTPException(status_code=409, detail=_moved(exc, payload.whole_bill))
        except QueueFull:
            raise HTTPException(status_code=429, detail="Pesanan meja ini sudah panjang sekali — tambah pesanan langsung di kasir ya")
        except TicketUnavailable as exc:
            raise HTTPException(status_code=409, detail=_unavailable(exc))
        except (ItemNotFound, VariantNotFound):
            raise HTTPException(status_code=404, detail="Menu tidak ditemukan — coba muat ulang halaman")
        except ChoiceMissing as exc:
            from app.api.pos import choice_missing_message

            raise HTTPException(status_code=422, detail=choice_missing_message(exc))
        except ModifierSelectionInvalid as exc:
            raise HTTPException(status_code=422, detail=f"Pilihan '{exc.group_name}' perlu diperiksa lagi" if exc.group_name else "Pilihan tambahan sudah tidak tersedia")
        config = await pricing_config(session, business_id)
        private = (ticket.cart or {}).get("access_key") == payload.key
        return ticket_out(ticket, viewer_ref=ref, private=private, config=config)


_CLOSED_FOR_GUEST = {
    "completed": "Tagihan ini sudah dibayar — kalau mau pesan lagi, buat pesanan baru dari menu ya",
    "voided": "Pesanan ini sudah dibatalkan kasir — tanyakan ke kasir ya",
    "refunded": "Pesanan ini sudah dibatalkan kasir — tanyakan ke kasir ya",
}


_CANNOT_PRICE = "Harga pesanan ini tidak bisa dihitung — tolong pesan langsung ke kasir ya"


def _unavailable(exc: TicketUnavailable, then: str = "pilih menu lain ya") -> str:
    """By the name of the dish: what it is made of, and how much of that is left, is the café's own business."""
    if exc.short.some:
        return f"{exc.item_name} tidak cukup untuk pesanan ini — kurangi jumlahnya atau pilih menu lain ya"
    return f"{exc.item_name} sedang tidak tersedia — {then}"


def _shown(free) -> dict[uuid.UUID, Decimal] | None:
    if free is None:
        return None
    out: dict[uuid.UUID, Decimal] = {}
    for b in free:
        out[b.item_id] = out.get(b.item_id, Decimal(0)) + b.quantity
    return out


def _sold_out_since(exc: SoldOutSince) -> str:
    """The total stays the same: a free item never counted in it."""
    why = "baru saja habis" if exc.sold_out else "sudah tidak berlaku untuk pesanan ini"
    return f"{' dan '.join(exc.names)} gratis {why} — total pesananmu tetap sama. Periksa lagi, lalu kirim kalau mau lanjut"


def _moved(exc: QuoteMoved, whole_bill: bool) -> str:
    """The menu changed, or the bill did because somebody else at the table was faster."""
    if not whole_bill:
        return "Harga menu baru saja berubah — periksa lagi total pesananmu sebelum mengirim"
    now, shown = (f"{'−' if n < 0 else ''}Rp {abs(n):,.0f}".replace(",", ".") for n in (exc.now, exc.shown))
    return f"Total pesananmu berubah: sekarang {now}, tadi {shown}. Periksa lagi, lalu kirim kalau mau lanjut"


def _specs(lines) -> list[OrderLineSpec]:
    if any(l.quantity % 1 for l in lines):   # a guest orders portions; the till may sell by weight
        raise HTTPException(status_code=422, detail="Jumlahnya belum pas, pesan per porsi utuh ya")
    return [
        OrderLineSpec(item_id=l.item_id, variant_id=l.variant_id, modifier_ids=list(l.modifier_ids), quantity=l.quantity, notes=l.notes)
        for l in lines
    ]


@router.post("/{menu_token}/quote", response_model=MenuQuoteOut)
async def quote(menu_token: str, payload: MenuQuoteIn):
    """Price a guest's cart without placing it (svc-5): the total they confirm
    is what their bill will rise by. Writes nothing."""
    from app.services.tickets import bill_to_join, price_round

    business_id = _menu_business_id(menu_token)
    async with tenant_session(business_id) as session:
        try:
            order, own = await bill_to_join(session, order_type=payload.order_type, table_label=payload.table_label,
                                            order_id=payload.order_id, key=payload.key) or (None, True)
            now = await price_round(session, business_id=business_id, lines=_specs(payload.lines), order=order, own=own,
                                    order_type=order.order_type if order is not None else payload.order_type)
        except ItemNotFound:
            raise HTTPException(status_code=404, detail="Menu tidak ditemukan — coba muat ulang halaman")
        except VariantNotFound:
            raise HTTPException(status_code=404, detail="Ukuran menu tidak ditemukan atau sudah tidak tersedia")
        except ChoiceMissing as exc:
            from app.api.pos import choice_missing_message

            raise HTTPException(status_code=422, detail=choice_missing_message(exc))
        except ModifierSelectionInvalid as exc:
            raise HTTPException(status_code=422, detail=f"Pilihan '{exc.group_name}' perlu diperiksa lagi" if exc.group_name else "Pilihan tambahan sudah tidak tersedia")
        except TicketUnavailable as exc:
            raise HTTPException(status_code=409, detail=_unavailable(exc, "hapus dari pesanan atau pilih menu lain ya"))
        except PricingInvalid:
            raise HTTPException(status_code=422, detail=_CANNOT_PRICE)
        config = now.bill.config
        return MenuQuoteOut(
            joins=order is not None,
            lines=[MenuQuoteLineOut(item_id=uuid.UUID(l["item_id"]), unit_price=l["unit_price"], line_total=l["line_total"],
                                    promo_discount=l["promo_discount"]) for l in now.new],
            bonus=bonus_out({"bonus": await free_lines(session, now.bill, now.bonus)}),
            bonus_out=bonus_out({"bonus": await free_lines(session, now.bill, now.bonus_out)}),
            promos=now.promos, promo_total=now.promo_total, subtotal=now.subtotal, service_charge=now.service_charge,
            tax_total=now.tax_total, tax_inclusive=config.tax_inclusive, rounding=now.rounding, total=now.total,
            tax_label=config.tax_label, tax_rate=config.tax_rate,
        )

