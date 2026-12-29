import uuid
from datetime import date, datetime
from decimal import Decimal

from pydantic import BaseModel, Field, model_validator


class PosStaffOut(BaseModel):
    id: uuid.UUID
    name: str
    role: str

    model_config = {"from_attributes": True}


class PosBusinessOut(BaseModel):
    business_name: str
    staff: list[PosStaffOut]
    language_preference: str = "id"
    timezone: str | None = None      # the café's own clock: every screen shows its times in it


class PosLoginIn(BaseModel):
    pairing_token: str
    staff_id: uuid.UUID
    pin: str = Field(min_length=4, max_length=6, pattern=r"^\d{4,6}$")


class PosLoginOut(BaseModel):
    token: str
    staff_name: str
    business_name: str


class PosVariantOut(BaseModel):
    id: uuid.UUID
    name: str
    sell_price: Decimal
    is_default: bool

    model_config = {"from_attributes": True}


class TillVariantOut(PosVariantOut):
    available: bool = True               # one more of this size can be made or given
    servings_left: int | None = None     # with a recipe: how many the ingredients still make, 999 at most; None: it is counted


class PosModifierOut(BaseModel):
    id: uuid.UUID
    name: str
    price_delta: Decimal
    is_default: bool

    model_config = {"from_attributes": True}


class PosModifierGroupOut(BaseModel):
    id: uuid.UUID
    name: str
    selection: str          # single | multi
    is_required: bool
    min_select: int
    max_select: int | None
    modifiers: list[PosModifierOut]


class ItemOut(BaseModel):
    id: uuid.UUID
    name: str
    unit: str
    current_stock: Decimal
    sell_price: Decimal
    reorder_threshold: Decimal
    variants: list[TillVariantOut] = []  # active variants, default first (M4-T1)
    modifier_groups: list[PosModifierGroupOut] = []  # active groups (M4-T2)
    made_to_order: bool = False  # has a recipe: components are consumed, not this stock (M4-T4)
    prep_station: str | None = None  # prt-2
    menu_category: str | None = None  # till-10: the section it is listed under
    available: bool = True      # can still be ordered: false when every size of it is out (services/free_items.py)
    left: Decimal | None = None      # a counted item: what is left after what open tables were already sent

    model_config = {"from_attributes": True}


class SaleIn(BaseModel):
    item_id: uuid.UUID
    quantity: Decimal = Field(ge=Decimal("0.001"), le=Decimal("999999"))
    # Not used: the price is the café's own. It came from the till once, and any
    # till could then sell at any price without the PIN a discount asks for.
    unit_price: Decimal | None = Field(default=None, ge=0)


class SaleOut(BaseModel):
    id: uuid.UUID
    item_id: uuid.UUID
    item_name: str
    quantity: Decimal
    unit_price: Decimal
    total_price: Decimal
    remaining_stock: Decimal
    sold_at: datetime


# ── Multi-line orders with split payment (M3-T3) ─────────────────────────────

from typing import Literal  # noqa: E402

PosPaymentMethod = Literal["cash", "qris", "transfer", "card", "ewallet", "points", "other"]  # points: M8-T2
PosOrderType = Literal["dine_in", "takeaway", "delivery", "pickup"]


class OrderLineIn(BaseModel):
    item_id: uuid.UUID
    variant_id: uuid.UUID | None = None  # None → the item's default variant
    modifier_ids: list[uuid.UUID] = Field(default_factory=list, max_length=20)
    quantity: Decimal = Field(ge=Decimal("0.001"), le=Decimal("999999"))
    unit_price: Decimal | None = Field(default=None, ge=0)   # not used, see SaleIn
    notes: str | None = Field(default=None, max_length=200)
    line_discount: Decimal = Field(default=Decimal(0), ge=0, le=Decimal("999999999"))  # rupiah off (M7-T4b)
    uid: str | None = Field(default=None, max_length=40)   # the line on an open bill this is (with `QuoteIn.order_id`)


class LineModifierOut(BaseModel):
    name: str
    price_delta: Decimal


class PaymentIn(BaseModel):
    method: PosPaymentMethod
    amount: Decimal = Field(gt=0, le=Decimal("999999999"))
    reference: str | None = Field(default=None, max_length=120)
    # till-5a: the cash the customer handed over, so the receipt can say the change.
    tendered: Decimal | None = Field(default=None, gt=0, le=Decimal("999999999"))

    @model_validator(mode="after")
    def _tendered_covers_cash(self):
        if self.tendered is not None and (self.method != "cash" or self.tendered < self.amount):
            raise ValueError("uang diterima hanya untuk tunai dan tidak boleh kurang dari jumlahnya")
        return self


class OrderIn(BaseModel):
    lines: list[OrderLineIn] = Field(min_length=1, max_length=50)
    payments: list[PaymentIn] = Field(max_length=10)   # none only when the bill comes to nothing
    priced_at: datetime | None = None   # `QuoteOut.priced_at` of the total the customer was shown
    order_type: PosOrderType = "takeaway"
    bill_discount: Decimal = Field(default=Decimal(0), ge=0, le=Decimal("999999999"))  # M7-T4b
    manager_pin: str | None = Field(default=None, min_length=4, max_length=6)  # required for a discount when the settings say so
    customer_id: uuid.UUID | None = None  # M8-T1: attach the customer
    voucher_code: str | None = Field(default=None, max_length=40)  # M8-T4
    # Order type routing (M11-T3): a table for dine-in; an address and a phone for delivery.
    table_label: str | None = Field(default=None, max_length=20)
    delivery_address: str | None = Field(default=None, max_length=300)
    guest_name: str | None = Field(default=None, max_length=60)
    guest_phone: str | None = Field(default=None, max_length=32)
    # svc-2: a double tap on "Bayar" or a retried request is the same sale.
    client_ref: str | None = Field(default=None, min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    parent_order_id: uuid.UUID | None = None   # svc-3: an addition to this paid order
    external_ref: str | None = Field(default=None, max_length=40)   # prt-1: driver pickup reference, typed by hand


# ── Customers at the till (M8-T1) ───────────────────────────────────────────


class PosCustomerOut(BaseModel):
    id: uuid.UUID
    name: str
    phone: str | None
    visits: int
    last_visit: datetime | None
    points_balance: int = 0
    points_value: Decimal = Decimal(0)   # what the balance pays for, at the programme's point value (M8-T2)


class PosLoyaltyOut(BaseModel):
    is_active: bool
    rupiah_per_point: Decimal
    point_value: Decimal
    min_redeem_points: int


class PosCustomerIn(BaseModel):
    """Quick add from the kiosk: a name and, usually, a phone."""

    name: str = Field(min_length=1, max_length=120)
    phone: str | None = Field(default=None, max_length=32)


class QuoteIn(BaseModel):
    """The cart, priced but not sold (M7-T4b): what the kiosk shows before payment.
    A table's open bill is quoted whole, so up to its 80 lines (bill-3)."""

    lines: list[OrderLineIn] = Field(min_length=1, max_length=100)
    bill_discount: Decimal = Field(default=Decimal(0), ge=0, le=Decimal("999999999"))
    voucher_code: str | None = Field(default=None, max_length=40)  # M8-T4
    order_type: PosOrderType = "takeaway"  # M11-T3: the type routes service charge and delivery fee
    order_id: uuid.UUID | None = None   # the open bill being quoted: its lines keep the promos they were ordered with


class QuoteLineOut(BaseModel):
    item_id: uuid.UUID
    unit_price: Decimal
    quantity: Decimal
    gross: Decimal
    line_discount: Decimal
    line_total: Decimal
    promo_discount: Decimal = Decimal(0)
    is_bonus: bool = False          # added by a promo, not rung up by the cashier (M8-T3)
    promo_name: str | None = None


class FreeItemOut(BaseModel):
    name: str
    quantity: Decimal
    promo_name: str


class PromoShort(BaseModel):
    name: str
    min_spend: Decimal


class QuotePromoOut(BaseModel):
    promo_id: uuid.UUID
    name: str
    amount: Decimal
    bonus_quantity: Decimal


class QuoteOut(BaseModel):
    subtotal: Decimal
    discount_total: Decimal
    promo_total: Decimal = Decimal(0)
    promos: list[QuotePromoOut] = []
    voucher_total: Decimal = Decimal(0)
    voucher_code: str | None = None
    voucher_error: str | None = None     # the code was given but cannot be used: why, in Indonesian
    service_charge: Decimal
    delivery_fee: Decimal = Decimal(0)   # M11-T3
    tax_total: Decimal
    tax_inclusive: bool
    rounding: Decimal
    total: Decimal
    discount_requires_pin: bool
    lines: list[QuoteLineOut]
    tax_label: str = "Pajak"          # till-5a: "PBJT 10% (termasuk)" on the panel
    tax_rate: Decimal = Decimal(0)
    priced_at: datetime | None = None   # sent back with the payment, so a promo that ends meanwhile still counts
    bonus_out: list[FreeItemOut] = []        # free items a promo would add, but they are sold out
    promos_short: list[PromoShort] = []      # promos on these items that the bill is too small for
    short: list[str] = []                    # what the payment would refuse for want of stock, each in the till's words


class OrderLineOut(BaseModel):
    id: uuid.UUID
    item_id: uuid.UUID
    variant_id: uuid.UUID | None = None
    item_name: str
    quantity: Decimal
    unit_price: Decimal
    line_discount: Decimal = Decimal(0)
    line_total: Decimal
    remaining_stock: Decimal
    modifiers: list[LineModifierOut] = []


class PaymentOut(BaseModel):
    id: uuid.UUID
    method: str
    amount: Decimal
    reference: str | None
    tendered: Decimal | None = None   # till-5a: cash handed over; change = tendered - amount


class OrderOut(BaseModel):
    id: uuid.UUID
    order_type: str
    table_label: str | None = None        # M11-T3
    delivery_address: str | None = None
    delivery_fee: Decimal = Decimal(0)
    customer_id: uuid.UUID | None = None
    points_earned: int = 0
    points_redeemed: int = 0
    subtotal: Decimal
    discount_total: Decimal = Decimal(0)
    promo_total: Decimal = Decimal(0)
    voucher_total: Decimal = Decimal(0)
    service_charge: Decimal = Decimal(0)
    tax_total: Decimal = Decimal(0)
    rounding: Decimal = Decimal(0)
    total: Decimal
    sold_at: datetime
    lines: list[OrderLineOut]
    payments: list[PaymentOut]
    parent_order_id: uuid.UUID | None = None   # svc-3
    parent_number: str | None = None
    order_no: str = ""                         # prt-1
    batch_no: int = 0
    bonus_out: list[FreeItemOut] = []          # free items that turned out to be sold out when this was paid


class ReceiptLineOut(BaseModel):
    name: str                       # item name
    variant: str | None             # the variant sold, by name ("Standar" too)
    size: str | None = None         # till-5a: how a customer reads it: the size only when the product has sizes
    quantity: Decimal
    unit_price: Decimal
    line_total: Decimal
    modifiers: list[LineModifierOut]
    notes: str | None
    not_sent: bool = False          # on a bill cancelled before payment: this never went out to be made


class TakenOffOut(BaseModel):
    """An item that was sent and then cancelled by itself, before its bill was paid or cancelled."""

    name: str
    size: str | None = None
    quantity: Decimal
    line_total: Decimal
    modifiers: list[str] = []
    reason: str | None = None
    at: datetime | None = None
    by: str | None = None


class ReceiptOut(BaseModel):
    order_id: uuid.UUID
    number: str                     # short human reference, last 8 of the id
    business_name: str
    staff_name: str | None
    customer_name: str | None = None
    points_earned: int = 0
    points_redeemed: int = 0
    status: str
    order_type: str
    table_label: str | None = None        # M11-T3
    delivery_address: str | None = None
    delivery_fee: Decimal = Decimal(0)
    sold_at: datetime
    lines: list[ReceiptLineOut]
    subtotal: Decimal
    discount_total: Decimal = Decimal(0)
    promo_total: Decimal = Decimal(0)
    promo_names: list[str] = []
    voucher_total: Decimal = Decimal(0)
    voucher_code: str | None = None
    service_charge: Decimal = Decimal(0)
    tax_total: Decimal = Decimal(0)
    tax_inclusive: bool = True        # true → tax_total is contained in the prices ("termasuk pajak")
    tax_label: str = "Pajak"          # till-5a: "PBJT"
    tax_rate: Decimal = Decimal(0)
    rounding: Decimal = Decimal(0)
    total: Decimal
    payments: list[PaymentOut]
    business_address: str | None = None      # till-5a: the café's details, from its settings
    business_phone: str | None = None
    business_instagram: str | None = None
    business_logo: bool = False        # till-12: the café prints its wordmark; screens draw the same lettering
    receipt_footer: str | None = None  # till-12: the café's own closing line
    language_preference: str = "id"
    timezone: str | None = None      # the café's own clock: every screen shows its times in it
    parent_number: str | None = None   # svc-3: printed as "Tambahan untuk #..."
    order_no: str = ""                 # prt-1: "042"
    service_date: date | None = None
    batch_no: int = 0
    external_ref: str | None = None


# ── Void / refund (M3-T4): reversals authorised by the manager (owner) PIN ────


class OrderSummaryOut(BaseModel):
    """One row of the recent-sales list (M15-T11). Enough to recognise the sale
    across the counter: the receipt number, the time, who rang it up, what it
    came to, and whether it has already been reversed."""

    id: uuid.UUID
    number: str
    sold_at: datetime
    status: str
    order_type: str
    total: Decimal
    line_count: int
    item_count: int                   # cups, not lines: 2 Americano are 2, half a kilo is 1
    staff_name: str | None = None
    customer_name: str | None = None
    table_label: str | None = None
    entry_source: str = "live"        # M15-T10: 'manual_backdated' was typed from paper
    order_no: str = ""                # prt-1
    service_date: date | None = None  # the day that number belongs to
    reversed_at: datetime | None = None   # when it was voided or refunded


class PaperSaleOut(OrderSummaryOut):
    drawer: str | None = None         # as in the quote: `closed` when that shift was counted already


class OrdersPage(BaseModel):
    total: int
    rows: list[OrderSummaryOut]


class SubmissionOut(BaseModel):
    """What became of a submission whose answer the till never got (kasir-5)."""

    id: uuid.UUID
    order_no: str
    batch_no: int = 0
    order_type: str
    table_label: str | None = None
    status: str                       # open · completed · voided · refunded
    total: Decimal


class DayTotal(BaseModel):
    count: int          # every bill of the day, voided ones included
    total: Decimal      # what guests paid that day, less what was given back that day


class DayDetail(BaseModel):
    voided: int = 0                       # of the day's bills: never became a sale
    refunded_earlier: Decimal = Decimal(0)   # given back that day for bills of other days: not in the rows under it


class CancelledBillOut(BaseModel):
    """A bill the kitchen had, cancelled before it was paid. Not a sale: `total`
    is everything that was ordered on it, `taken_off` included, and stands in no
    figure of the page."""

    id: uuid.UUID
    number: str
    order_no: str = ""
    service_date: date | None = None
    order_type: str
    table_label: str | None = None
    guest_name: str | None = None
    total: Decimal
    item_count: int
    cancelled_at: datetime
    cancelled_by: str | None = None
    reason: str | None = None
    taken_off: list[TakenOffOut] = []


class OwnerOrderOut(OrderSummaryOut):
    """`taken_off`: what the kitchen had and was cancelled off this bill before it was paid. In no figure."""

    taken_off: list[TakenOffOut] = []


class OwnerOrdersPage(OrdersPage):
    """The owner's list also carries each shown day's whole-day figures, so a
    day header never sums only the rows that fit on this page (fin-p0-8).
    Keys are business days, YYYY-MM-DD.
    `cancelled`: the bills cancelled before payment in the time this page covers,
    each on one page only; `cancelled_total` is how many the filters match."""
    rows: list[OwnerOrderOut]
    days: dict[str, DayTotal] = {}
    day_details: dict[str, DayDetail] = {}
    cancelled: list[CancelledBillOut] = []
    cancelled_total: int = 0


class ReversalIn(BaseModel):
    manager_pin: str = Field(min_length=4, max_length=6, pattern=r"^\d{4,6}$")
    note: str | None = Field(default=None, max_length=200)


class RefundIn(ReversalIn):
    restock: bool = True  # False when the goods are not coming back


class ReversalLineOut(BaseModel):
    id: uuid.UUID
    item_id: uuid.UUID
    quantity: Decimal      # negative: this is the reversing line
    line_total: Decimal    # negative
    stock_after: Decimal | None  # None when not restocked


class ReversalOut(BaseModel):
    order_id: uuid.UUID
    status: str            # voided | refunded
    reversing_lines: list[ReversalLineOut]
    reversing_payments: list[PaymentOut]


# ── Shifts (M7-T1) ──────────────────────────────────────────────────────────


class PosConfigOut(BaseModel):
    """How this café's till works (till-4 onwards)."""

    require_shift: bool = False      # no payment without the cashier's open shift
    receipt_mode: str = "always"     # till-5b: 'ask' = Kertas / QR / WhatsApp / Tidak perlu after payment
    whatsapp_receipts: bool = False  # till-5b/7: the bot's number is live; until then "Belum aktif"
    language_preference: str = "id"
    timezone: str | None = None      # the café's own clock: every screen shows its times in it
    day_start_hour: int = 0          # M15-T4: a shift or a slip from before this hour is of the day before


class ReceiptChoiceIn(BaseModel):
    choice: str = Field(pattern=r"^(paper|qr|whatsapp|none)$")


class ReceiptChoiceOut(BaseModel):
    choice: str
    receipt_code: str | None = None
    web_path: str | None = None       # "/struk/<code>", on the frontend's own origin
    whatsapp_link: str | None = None  # "https://wa.me/<bot>?text=STRUK%20<code>"
    print_job_id: uuid.UUID | None = None


class ShiftOpenIn(BaseModel):
    opening_float: Decimal = Field(default=Decimal(0), ge=0)


class ShiftCloseIn(BaseModel):
    counted_cash: Decimal = Field(ge=0)
    notes: str | None = Field(default=None, max_length=300)
    shift_id: uuid.UUID | None = None   # the shift that was counted; an older page does not say it


class ShiftOut(BaseModel):
    id: uuid.UUID
    staff_id: uuid.UUID
    staff_name: str
    status: str
    opening_float: Decimal
    opened_at: datetime
    closed_at: datetime | None
    closed_by: uuid.UUID | None
    cash_sales: Decimal
    cash_refunds: Decimal
    cash_in: Decimal
    cash_out: Decimal
    expected_cash: Decimal | None
    counted_cash: Decimal | None
    variance: Decimal | None
    notes: str | None


# ── Cash in and out (M7-T2) ─────────────────────────────────────────────────


class PosSupplierOut(BaseModel):
    id: uuid.UUID
    name: str

    model_config = {"from_attributes": True}


class CashMovementIn(BaseModel):
    kind: Literal["cash_in", "petty_cash", "supplier_payment", "bank_drop"]
    amount: Decimal = Field(gt=0)
    reason: str = Field(min_length=1, max_length=200)
    via: Literal["owner", "bank", "cash", "transfer"] | None = None
    category: str | None = Field(default=None, max_length=60)
    supplier_id: uuid.UUID | None = None


class ShiftTotalsOut(BaseModel):
    """Every shift of the café, not only the ones a page shows."""
    total: int
    closed: int
    off: int        # closed with a difference
    short: int      # of those, less cash than expected
    variance: Decimal


class CashMovementOut(BaseModel):
    id: uuid.UUID
    shift_id: uuid.UUID | None
    staff_id: uuid.UUID | None
    staff_name: str | None
    kind: str
    via: str
    direction: str
    amount: Decimal
    reason: str
    category: str | None
    supplier_id: uuid.UUID | None
    supplier_name: str | None
    expense_id: uuid.UUID | None
    occurred_at: datetime


class OwnerShiftOut(ShiftOut):
    movements: list[CashMovementOut] = []


# ── Kitchen display (M11-T2) ─────────────────────────────────────────────────

KitchenState = Literal["new", "preparing", "ready", "done"]


class KitchenLineOut(BaseModel):
    name: str
    quantity: Decimal
    modifiers: list[str] = []
    notes: str | None = None
    line_id: uuid.UUID | None = None      # svc-4: what "tick this line" points at
    item_name: str = ""
    size: str | None = None
    done: bool = False


class KitchenTicketOut(BaseModel):
    order_id: uuid.UUID
    code: str
    source: str
    order_type: str
    table_label: str | None
    guest_name: str | None
    note: str | None = None
    delivery_address: str | None = None   # M11-T3
    sold_at: datetime
    state: KitchenState
    state_since: datetime | None
    lines: list[KitchenLineOut]
    parent_code: str | None = None   # svc-3
    order_no: str = ""               # prt-1
    batch_no: int = 0
    status: str = "completed"        # svc-4: voided / refunded on a cancellation notice
    reversal_reason: str | None = None
    reversed_by: str | None = None
    reversed_at: datetime | None = None
    state_by: str | None = None
    paid: bool = True                # a table's bill is made before it is paid; `sold_at` is then when it was sent
    bill_id: uuid.UUID | None = None  # the order itself: later sends of a bill have an `order_id` of their own
    item_only: bool = False          # a cancellation of one item; the rest of the order is still to be made


class KitchenBoardOut(BaseModel):
    """Everything the kitchen screen draws, from one request (svc-4), with the
    server's clock so waiting times do not drift with a tablet's."""

    server_time: datetime
    language_preference: str = "id"
    timezone: str | None = None      # the café's own clock: every screen shows its times in it
    tickets: list[KitchenTicketOut]
    cancellations: list[KitchenTicketOut]
    history: list[KitchenTicketOut]


class KitchenLineIn(BaseModel):
    done: bool


class KitchenStateIn(BaseModel):
    state: KitchenState
    # svc-4: the state this device was showing. Given, the move must be the
    # next step from it and is refused if another device got there first.
    expected: KitchenState | None = None
