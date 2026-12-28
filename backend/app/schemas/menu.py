"""QR e-menu (M11-T1): what a guest sees and sends, and what the till sees of it."""
import uuid
from datetime import date, datetime
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, Field

from app.schemas.pos import PaymentIn, PosModifierGroupOut, PosVariantOut

MenuOrderType = Literal["dine_in", "takeaway"]


class MenuVariantOut(PosVariantOut):
    available: bool = True            # a size that needs more than there is, is out by itself


class MenuItemOut(BaseModel):
    """An item as the guest sees it: no stock figures, no costs — only whether
    it can be ordered right now."""

    id: uuid.UUID
    name: str
    unit: str
    sell_price: Decimal
    available: bool
    made_to_order: bool = False
    menu_category: str | None = None  # till-10: the section it is listed under
    promos: list[str] = []            # promos open right now on this item, by name
    free_out: list[str] = []          # free items its promos cannot give right now, by name: sold out, so not promised
    promo_price: Decimal | None = None   # what one costs with them, when that is simply less
    variants: list[MenuVariantOut] = []
    modifier_groups: list[PosModifierGroupOut] = []


class MenuOut(BaseModel):
    business_name: str
    language_preference: str = "id"
    timezone: str | None = None      # the café's own clock: every screen shows its times in it
    items: list[MenuItemOut]


class TicketLineIn(BaseModel):
    item_id: uuid.UUID
    variant_id: uuid.UUID | None = None
    modifier_ids: list[uuid.UUID] = Field(default_factory=list, max_length=20)
    quantity: Decimal = Field(ge=Decimal("0.001"), le=Decimal("99"))
    notes: str | None = Field(default=None, max_length=200)
    # bill-1: the line's identity on an open order, as the server gave it
    uid: str | None = Field(default=None, min_length=6, max_length=40, pattern=r"^[A-Za-z0-9_-]+$")


class GuestLineIn(TicketLineIn):
    """A guest orders whole portions; half a dish or a weighed one is the cashier's."""

    quantity: Decimal = Field(ge=1, le=Decimal("99"), multiple_of=1)


class DraftLineIn(TicketLineIn):
    """A line as the till sends it. Only the till can discount one; not said
    (an older page) leaves what the bill already holds."""

    line_discount: Decimal | None = Field(default=None, ge=0, le=Decimal("999999999"))


class BonusOut(BaseModel):
    """A free item a promo adds to the order."""

    item_id: uuid.UUID
    name: str
    size: str | None = None
    quantity: Decimal
    unit_price: Decimal            # its list price; the promo takes all of it off
    promo_name: str


class PromoShortOut(BaseModel):
    """A promo the bill is too small for: it needs `min_spend` on the whole bill."""

    name: str
    min_spend: Decimal


class FreeShownIn(BaseModel):
    item_id: uuid.UUID
    quantity: Decimal = Field(gt=0, le=Decimal("9999"))


class TicketIn(BaseModel):
    lines: list[GuestLineIn] = Field(min_length=1, max_length=30)
    order_type: MenuOrderType = "dine_in"
    table_label: str | None = Field(default=None, max_length=20)
    guest_name: str | None = Field(default=None, max_length=60)
    guest_phone: str | None = Field(default=None, max_length=32)
    note: str | None = Field(default=None, max_length=200)
    # svc-2: the phone names this submission once; a retry after a dropped
    # connection returns the same ticket instead of a second one.
    client_ref: str | None = Field(default=None, min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    # svc-5: the total the guest was shown (from /quote). If the server now
    # prices the same cart differently the order is refused and re-quoted.
    # Joining a bill, it is what the bill rises by: below zero when the round earns a promo.
    expected_total: Decimal | None = Field(default=None, ge=-999999999, le=999999999)
    # This page asked for the price together with the bill it joins. An older
    # page asked for its new items alone, and is refused in the words it knows.
    whole_bill: bool = False
    # The free items the phone showed. One that sold out meanwhile is said
    # before the order goes; an older page does not send this.
    expected_free: list[FreeShownIn] | None = Field(default=None, max_length=60)


class MenuQuoteIn(BaseModel):
    """Which bill the items join: this phone's own (`order_id` with its `key`), or the one of its table."""

    lines: list[GuestLineIn] = Field(min_length=1, max_length=30)
    order_type: MenuOrderType = "dine_in"
    table_label: str | None = Field(default=None, max_length=20)
    order_id: uuid.UUID | None = None
    key: str | None = Field(default=None, max_length=64)


class MenuQuoteLineOut(BaseModel):
    item_id: uuid.UUID
    unit_price: Decimal
    line_total: Decimal                      # before the promo
    promo_discount: Decimal = Decimal(0)     # what a promo takes off this line


class MenuQuoteOut(BaseModel):
    """The estimate a guest confirms before sending (svc-5): the same pricing
    the cashier will run, tax and service included. On a bill that is already open
    (`joins`) every figure is what these items add to it."""

    lines: list[MenuQuoteLineOut]
    joins: bool = False
    bonus: list[BonusOut] = []
    bonus_out: list[BonusOut] = []    # free items a promo would add, but they are sold out
    promos: list[str] = []            # by name, what makes up promo_total
    promo_total: Decimal = Decimal(0)
    subtotal: Decimal
    service_charge: Decimal
    tax_total: Decimal
    tax_inclusive: bool
    rounding: Decimal
    total: Decimal
    tax_label: str = "Pajak"          # till-5a: the same words as the receipt
    tax_rate: Decimal = Decimal(0)


class TicketLineOut(BaseModel):
    item_id: uuid.UUID
    name: str                      # item, with its size when it has one
    modifiers: list[str] = []
    quantity: Decimal
    unit_price: Decimal
    line_total: Decimal
    notes: str | None = None
    # What the till needs to reopen the line with the same answers (svc-2).
    variant_id: uuid.UUID | None = None
    size: str | None = None
    modifier_ids: list[uuid.UUID] = []
    # bill-2: whose line it is (the phone asking), whether the cashier sent it,
    # and which ordering round added it (1 = initial order, 2+ = add-on rounds).
    mine: bool = False
    sent: bool = False
    round: int = 1
    sent_batch: int | None = None
    line_discount: Decimal = Decimal(0)      # `line_total` is before these two
    promo_discount: Decimal = Decimal(0)


class TicketOut(BaseModel):
    """A ticket as the guest (and the till) sees it. Totals are the estimate at
    placing time until the ticket is settled; after that, the sale's figures."""

    id: uuid.UUID
    code: str
    status: Literal["open", "completed", "voided", "refunded"]
    order_type: str
    table_label: str | None
    guest_name: str | None
    note: str | None = None
    placed_at: datetime
    closed_at: datetime | None = None  # paid, or cancelled before it was paid
    lines: list[TicketLineOut]
    bonus: list[BonusOut] = []
    bonus_out: list[BonusOut] = []    # sold out: not on this order, and nothing was charged for it
    discount_total: Decimal = Decimal(0)
    promo_total: Decimal = Decimal(0)
    voucher_total: Decimal = Decimal(0)
    subtotal: Decimal
    service_charge: Decimal
    tax_total: Decimal
    tax_label: str = "Pajak"          # till-5a: the same words as the cart and receipt
    tax_rate: Decimal = Decimal(0)
    tax_inclusive: bool = False
    rounding: Decimal
    total: Decimal
    is_estimate: bool
    receipt_code: str | None = None   # till-5b: set once a web/WhatsApp receipt exists for this paid order
    order_no: str | None = None         # prt-1: "042", the number said at the counter
    batch_no: int = 0
    kitchen_state: str | None = None   # once paid: new · preparing · ready · done (M11-T2)
    access_key: str | None = None      # svc-5: returned to the device that placed it, nobody else
    revised: bool = False              # svc-5: the cashier changed it after it was sent
    # bill-2: what the guest may be told, and nothing more:
    #   waiting    some of this phone's items wait for the cashier to send them
    #   sent       everything of theirs went to the Bar/Dapur; the nota comes to the table
    #   pay        an order that is paid before it is made (takeaway): pay at the counter
    #   paid       paid; the bill is closed
    #   cancelled  voided or refunded
    stage: Literal["waiting", "sent", "pay", "paid", "cancelled"] = "pay"
    can_add: bool = False              # this phone may add more to this open bill
    was_paid: bool = False             # it was paid once, also when it has been voided or refunded since


class GuestAddIn(BaseModel):
    """A guest adds more to their open bill from the phone (bill-2). The key is
    the one this phone was given when it placed or joined."""

    key: str = Field(min_length=8, max_length=64)
    lines: list[GuestLineIn] = Field(min_length=1, max_length=30)
    note: str | None = Field(default=None, max_length=200)
    client_ref: str | None = Field(default=None, min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    expected_total: Decimal | None = Field(default=None, ge=-999999999, le=999999999)   # what the bill rises by, see TicketIn
    whole_bill: bool = False
    expected_free: list[FreeShownIn] | None = Field(default=None, max_length=60)


class PosTicketOut(TicketOut):
    guest_phone: str | None = None


class TicketSettleIn(BaseModel):
    """What the till adds when it takes payment — the same knobs as a sale."""

    payments: list[PaymentIn] = Field(max_length=10)   # none only when the bill comes to nothing
    priced_at: datetime | None = None   # `QuoteOut.priced_at`; an older page does not send it (tickets.settle_ticket)
    bill_discount: Decimal = Field(default=Decimal(0), ge=0, le=Decimal("999999999"))
    manager_pin: str | None = Field(default=None, min_length=4, max_length=6)
    customer_id: uuid.UUID | None = None
    voucher_code: str | None = Field(default=None, max_length=40)
    rev: int | None = Field(default=None, ge=0)   # svc-2: the version the cashier is looking at
    client_ref: str | None = Field(default=None, min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")


class TicketCancelIn(BaseModel):
    reason: str | None = Field(default=None, max_length=200)


class MenuLinkOut(BaseModel):
    menu_token: str
    menu_path: str


# ── Open orders at the till (svc-2) ──────────────────────────────────────────

DraftOrderType = Literal["dine_in", "takeaway", "pickup"]


class DraftIn(BaseModel):
    """A cashier parks an unpaid order. Prices are never sent: the server prices it."""

    lines: list[DraftLineIn] = Field(min_length=1, max_length=50)
    priced_at: datetime | None = None
    order_type: DraftOrderType = "takeaway"
    table_label: str | None = Field(default=None, max_length=20)
    guest_name: str | None = Field(default=None, max_length=60)
    note: str | None = Field(default=None, max_length=200)
    client_ref: str | None = Field(default=None, min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    parent_order_id: uuid.UUID | None = None   # svc-3: held addition to a paid order
    external_ref: str | None = Field(default=None, max_length=40)   # prt-1: a driver's or platform's reference, typed by hand
    send: bool = False   # bill-1: open the table's bill and send it to be made, in one step
    manager_pin: str | None = Field(default=None, min_length=4, max_length=6)   # when a discount goes out with it


class OpenOrderUpdateIn(BaseModel):
    """Replace an unpaid order's cart. `rev` is the version the device loaded.
    On a bill with sent lines, `lines` is the unsent part (sent lines are kept
    and may be repeated unchanged); it may then be empty."""

    rev: int = Field(ge=0)
    lines: list[DraftLineIn] = Field(max_length=50)
    priced_at: datetime | None = None
    order_type: DraftOrderType | None = None
    table_label: str | None = Field(default=None, max_length=20)
    guest_name: str | None = Field(default=None, max_length=60)
    note: str | None = Field(default=None, max_length=200)
    external_ref: str | None = Field(default=None, max_length=40)
    send: bool = False   # bill-1: save, then send the unsent lines to be made
    manager_pin: str | None = Field(default=None, min_length=4, max_length=6)   # when a discount goes out with it


class ActiveLineOut(BaseModel):
    name: str
    size: str | None = None
    quantity: Decimal
    modifiers: list[str] = []
    notes: str | None = None
    line_total: Decimal | None = None
    item_id: uuid.UUID | None = None
    variant_id: uuid.UUID | None = None
    modifier_ids: list[uuid.UUID] = []
    done: bool = False
    uid: str | None = None            # bill-1: the line's identity on an open order
    sent_batch: int | None = None     # bill-1: which send it went out in; None = not sent yet
    from_guest: bool = False          # bill-2: a guest added it from the QR menu
    guest_name: str | None = None
    line_discount: Decimal = Decimal(0)   # the cashier's, off this line; `line_total` is before it
    promo_discount: Decimal = Decimal(0)
    discount_approved: bool = False       # a manager said yes when it was sent; payment does not ask again


class CancelledLineOut(BaseModel):
    """A sent item taken off an open bill (bill-1): kept, with why."""

    name: str
    size: str | None = None
    quantity: Decimal
    modifiers: list[str] = []
    sent_batch: int
    reason: str
    at: datetime


class ActiveOrderOut(BaseModel):
    """One order the counter is still responsible for: unpaid, or paid and not
    yet handed over. Payment and preparation are separate facts (svc-2)."""

    id: uuid.UUID
    code: str                       # what is called out: M-1A2B for QR, #1A2B at the till
    number: str                     # the receipt number, last 8 of the id
    source: Literal["pos", "menu"]
    status: str                     # open · completed · voided · refunded
    payment: Literal["unpaid", "paid", "cancelled", "reversed"]
    prep: Literal["new", "preparing", "ready", "done"] | None = None   # None until paid
    order_type: str
    table_label: str | None = None
    guest_name: str | None = None
    note: str | None = None
    placed_at: datetime
    paid_at: datetime | None = None
    prep_since: datetime | None = None
    total: Decimal
    subtotal: Decimal = Decimal(0)
    discount_total: Decimal = Decimal(0)
    promo_total: Decimal = Decimal(0)
    bonus: list[BonusOut] = []            # free items a promo adds
    bonus_out: list[BonusOut] = []        # the ones that are sold out: staff may offer something else
    promos_short: list[PromoShortOut] = []   # promos on its items that this bill is too small for
    nota_total: Decimal | None = None     # what the last bill printed for the table says
    nota_promos: list[str] = []           # the promos that were on it, by name
    is_estimate: bool
    rev: int = 0
    staff_name: str | None = None
    lines: list[ActiveLineOut]
    parent_id: uuid.UUID | None = None
    parent_code: str | None = None
    # prt-1: the daily service number, its day, and which batch of the family
    order_no: str = ""
    service_date: date | None = None
    batch_no: int = 0
    external_ref: str | None = None
    previous_day: bool = False       # numbered on an earlier business day than today
    # svc-5: unpaid lines whose catalogue price or availability moved since
    # they were priced. Payment is refused until the order is re-priced.
    price_changes: list["PriceChangeOut"] = []
    print_jobs: list["PrintSummaryOut"] = []   # prt-4
    # bill-1: an open bill is sent in batches before it is paid
    sent_batches: int = 0
    unsent_count: int = 0             # lines not sent yet ("perlu dikirim")
    cancelled_lines: list[CancelledLineOut] = []


class PrintSummaryOut(BaseModel):
    """The latest job of one kind for an order (prt-4): what the counter may say
    about that piece of paper, and nothing more."""

    job_id: uuid.UUID
    kind: str            # receipt · nota · bar_ticket · kitchen_ticket · bar_cancel · kitchen_cancel
    printer: str         # front · kitchen
    status: str          # pending · sending · uncertain · printed · failed · cancelled
    reprints: int = 0
    batch: int | None = None   # bill-1: which send of an open bill (1, 2, ...); None for paper written at payment
    moved: bool = False        # a PINDAH MEJA slip; `kind` is the station's ordinary slip


class PriceChangeOut(BaseModel):
    name: str
    was: Decimal | None
    now: Decimal | None


class RepriceIn(BaseModel):
    rev: int = Field(ge=0)


class SendIn(BaseModel):
    """Send an open bill's unsent lines to be made (bill-1)."""

    rev: int = Field(ge=0)
    manager_pin: str | None = Field(default=None, min_length=4, max_length=6)   # when a discount goes out with it


class LineCancelIn(BaseModel):
    """Take a sent item off an open bill (bill-1). No PIN: this is the
    cashier's call. The reason is required and printed for the station."""

    rev: int = Field(ge=0)
    quantity: Decimal | None = Field(default=None, gt=0, le=Decimal("99"))   # None: the whole line
    reason: str = Field(min_length=1, max_length=200)


ActiveOrderOut.model_rebuild()
