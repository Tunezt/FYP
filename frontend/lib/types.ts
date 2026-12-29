export type Overview = {
  business_name: string;
  today_revenue: number;
  today_transactions: number;
  yesterday_revenue: number;
  month_revenue: number;
  month_expenses: number;
  month_net: number;
  // "vs before" as the server rules it: the same stretch of the previous period.
  today_compare_revenue: number;
  today_delta_pct: number | null;
  today_refunds_earlier?: number; // given back today for sales of other days
  today_compare_label: string;
  month_compare_net: number;
  month_net_delta_pct: number | null;
  month_compare_label: string;
  unacknowledged_alerts: number;
  low_stock_items: number;
  onboarding_completed: boolean;
  ever_sold?: boolean; // absent on an older server
  till_opened?: boolean;
};

export type TrendPoint = {
  date: string;
  revenue: number;
  transactions: number;
  refunds_earlier?: number; // given back that day for sales of other days
  before_first_sale?: boolean; // this café did not sell yet
};

export type SaleRow = {
  id: string;
  item_name: string;
  staff_name: string;
  quantity: string;
  unit_price: string;
  total_price: string;
  sold_at: string;
};

export type Page<T> = { total: number; page: number; page_size: number; rows: T[] };

/** The totals cover everything the filter matches and whole days, not only this page. */
export type ExpensesPage = Page<ExpenseRow> & {
  amount_total?: string;
  counted?: number; // `total` without what was cancelled
  days?: Record<string, { count: number; total: string }>;
};

export type InventoryItem = {
  id: string;
  name: string;
  unit: string;
  current_stock: string;
  cost_price: string;
  sell_price: string;
  reorder_threshold: string;
  avg_daily_usage: number | null;
  days_remaining: number | null;
  delivery_days?: number | null; // p2-5: the next-delivery horizon the Peringatan rule uses
  delivery_known?: boolean; // two deliveries or more were seen; else delivery_days is only how far ahead we look
  below_reorder_threshold: boolean;
  made_to_order?: boolean; // has a recipe: current_stock is not a figure; ingredients are
  servings_left?: number | null;
  limiting_ingredient?: string | null;
  prep_station?: PrepStation | null; // prt-2: null = not decided yet
  menu_category?: string | null; // till-10: the till's and QR menu's section
};

/** Runs out before the next delivery: the same rule as the stock-out alert
 * (days left < the item's typical delivery gap), so Stok and Peringatan agree. */
export function runsOutBeforeDelivery(item: InventoryItem): boolean {
  return (
    !item.made_to_order &&
    item.days_remaining != null &&
    item.delivery_days != null &&
    item.days_remaining < item.delivery_days
  );
}

/** How red a stock warning is, the same rule as the server's alerts and
 * messages: out, or a day and less left = high (red); three days and less, out
 * before the next delivery, or under the minimum = medium (light red). */
export function stockLevel(item: InventoryItem): "high" | "medium" | null {
  if (item.made_to_order) return item.servings_left === 0 ? "high" : null;
  const days = item.days_remaining;
  if (Number(item.current_stock) <= 0 || (days !== null && days <= 1)) return "high";
  return (days !== null && days <= 3) || runsOutBeforeDelivery(item) || item.below_reorder_threshold ? "medium" : null;
}

/** The most urgent first; a drink whose ingredients ran out comes after the
 * ingredients themselves. */
export function byStockUrgency(a: InventoryItem, b: InventoryItem): number {
  const rank = (i: InventoryItem) => (stockLevel(i) === "high" ? (i.made_to_order ? 1 : 0) : 2);
  return rank(a) - rank(b) || (a.days_remaining ?? 99) - (b.days_remaining ?? 99) || Number(a.current_stock) - Number(b.current_stock);
}

export type PrepStation = "bar" | "kitchen" | "none";
export const PREP_STATION_LABEL: Record<PrepStation, string> = {
  bar: "Bar (depan)",
  kitchen: "Dapur",
  none: "Tanpa persiapan",
};
export const PREP_STATION_LABEL_EN: Record<PrepStation, string> = {
  bar: "Bar (front)",
  kitchen: "Kitchen",
  none: "No prep",
};
export function prepStationLabel(station: PrepStation, lang: "id" | "en" = "id"): string {
  return lang === "en" ? PREP_STATION_LABEL_EN[station] : PREP_STATION_LABEL[station];
}

export type ExpenseRow = {
  id: string;
  amount: string;
  category: string | null;
  description: string | null;
  source: string;
  receipt_id: string | null;
  occurred_at: string;
  // A server that cannot cancel yet leaves these out.
  cancelled_at?: string | null; // cancelled then; also on the cancellation itself
  cancels?: string | null; // a cancellation: which one it takes back
  can_cancel?: boolean;
  drawer?: { cashier: string; open: boolean } | null; // paid from this till
  goods?: string[]; // what its receipt photo brought into stock
};

export type PnlMonth = {
  month: string;
  revenue: number;
  expenses: number;
  net: number;
  /** Paid to suppliers from the drawer this month, in none of the three. Missing from an older server. */
  supplier_paid?: number;
};

/** `AlertRow.metric`: what the kitchen had was paid while the stock did not cover it (backend services/short_served.py). */
export const SERVED_SHORT = "served_short";

export type AlertRow = {
  id: string;
  type: "anomaly" | "low_stock" | "margin_drop" | "stockout_risk" | "void_rate" | "supplier_price" | "backup_failed";
  metric: string | null;
  severity: "low" | "medium" | "high";
  message: string;
  related_item_name: string | null;
  is_acknowledged: boolean;
  created_at: string;
};

export type ReceiptRow = {
  id: string;
  supplier: string | null;
  total_amount: string | null;
  occurred_at: string | null;
  created_at: string;
  image_signed_url: string | null;
  /** The photo storage did not answer. Missing from an older server. */
  image_unreachable?: boolean;
  item_count: number;
};

export type Business = {
  id: string;
  name: string;
  business_type: string;
  owner_phone: string;
  language_preference: string;
  timezone: string;
  /** M15-T4: the hour the business day starts (0..23). 0 = calendar day. */
  day_start_hour: number;
  require_shift?: boolean; // till-4: no sale at the till without an open shift
  till_device_lock?: boolean; // kasir-1: the till opens on one tablet only
  till_device_bound_at?: string | null; // when a tablet was bound; null = none yet
  extra_owner_numbers?: { name: string; phone: string; added_at?: string | null }[]; // wa-gw-4: more numbers for the WhatsApp assistant
  // till-5a: printed on receipts; empty ones are left off the paper.
  address?: string | null;
  contact_phone?: string | null;
  instagram?: string | null;
  receipt_mode?: "always" | "ask"; // till-5b: the customer's receipt only when asked
  receipt_logo?: boolean; // till-12: the wordmark prints at the top of receipts
  receipt_footer?: string | null; // till-12: the café's own closing line
  onboarding_completed_at: string | null;
};

export type StaffMember = {
  id: string;
  name: string;
  /** M15-T7: `manager` approves voids, refunds and discounts at the till
   *  and nothing else — the dashboard needs owner scope. */
  role: "owner" | "staff" | "manager";
  is_active: boolean;
  created_at: string;
};

// Till sessions and the cash that moved through them (M7-T1 … M7-T3).
export type ShiftRow = {
  id: string;
  staff_id: string;
  staff_name: string;
  status: "open" | "closed";
  opening_float: string;
  opened_at: string;
  closed_at: string | null;
  closed_by: string | null;
  cash_sales: string;
  cash_refunds: string;
  cash_in: string;
  cash_out: string;
  expected_cash: string | null;
  counted_cash: string | null;
  variance: string | null;
  notes: string | null;
  movements?: CashMovementRow[]; // the cash that went in and out of this drawer
};

/** Over every shift there ever was, not only the ones on the page. */
export type ShiftTotals = { total: number; closed: number; off: number; short: number; variance: string };

/** One manager authorisation (M15-T7): a void, a refund, or a discount that
 *  needed a PIN. `approver_role` is the role held when it was approved. */
export type ApprovalRow = {
  id: string;
  order_id: string | null;
  action: "discount" | "void" | "refund";
  approved_by: string;
  approver_name: string;
  approver_role: string;
  requested_by: string | null;
  requested_by_name: string | null;
  amount: string | null;
  note: string | null;
  created_at: string;
};

/** How many items an order has, counted the way the till and the receipt do. */
export const itemsOn = (o: { item_count?: number; line_count: number }) => o.item_count ?? o.line_count;

/** Orders as the owner searches them (M15-T11). `number` is the receipt's short
 *  reference — the last eight characters of the id — which is what a customer
 *  can actually read off a printed slip. */
export type OrderRow = {
  id: string;
  number: string;
  sold_at: string;
  status: "completed" | "voided" | "refunded";
  order_type: string;
  total: string;
  line_count: number;
  item_count?: number; // cups, not lines: 2 Americano are 2 items, half a kilo is 1
  staff_name: string | null;
  customer_name: string | null;
  table_label: string | null;
  /** M15-T10: "manual_backdated" was typed in afterwards from a paper slip. */
  entry_source: "live" | "manual_backdated";
  order_no?: string; // prt-1: daily service number, "" for orders before it existed
  service_date?: string | null;
  reversed_at?: string | null; // when it was voided or refunded
  /** Cancelled off this bill after the kitchen had it, before it was paid. In no figure. Missing from an older server. */
  taken_off?: TakenOff[];
};

/** An item that was sent and then cancelled by itself. */
export type TakenOff = {
  name: string;
  size: string | null;
  quantity: string;
  line_total: string;
  modifiers: string[];
  reason: string | null;
  at?: string | null;
  by?: string | null;
};

export type OrdersPage = {
  total: number;
  rows: OrderRow[];
  /** Whole-day figures per business day (YYYY-MM-DD) for the days on this page. */
  days?: Record<string, { count: number; total: string }>;
  /** What the day's figures already leave out: voided bills, and money given back for other days' bills. */
  day_details?: Record<string, { voided: number; refunded_earlier: string }>;
  /** Cancelled before anybody paid, in the time this page covers. In no figure. Missing from an older server. */
  cancelled?: CancelledBill[];
  cancelled_total?: number;
};

/** A bill the kitchen had, cancelled before it was paid: never a sale, and nothing was given back. */
export type CancelledBill = {
  id: string;
  number: string;
  order_no?: string;
  order_type: string;
  table_label: string | null;
  guest_name: string | null;
  total: string;
  item_count: number;
  cancelled_at: string;
  cancelled_by: string | null;
  reason: string | null;
  /** Items that were sent and cancelled one by one before that. */
  taken_off: TakenOff[];
};

export type ReceiptLine = {
  name: string;
  variant: string | null;
  size?: string | null; // till-5a: written only when the product has sizes
  quantity: string;
  unit_price: string;
  line_total: string;
  modifiers: { name: string; price_delta: string }[];
  notes: string | null;
  not_sent?: boolean; // on a bill cancelled before payment: this never went out to be made
};

/** The same shape the till prints, from the same endpoint shaping function. */
export type Receipt = {
  order_id: string;
  number: string;
  business_name: string;
  staff_name: string | null;
  customer_name: string | null;
  status: string;
  order_type: string;
  sold_at: string;
  lines: ReceiptLine[];
  subtotal: string;
  discount_total?: string;
  promo_total?: string;
  voucher_total?: string;
  service_charge?: string;
  tax_total?: string;
  tax_inclusive?: boolean;
  tax_label?: string;
  delivery_fee?: string;
  rounding?: string;
  total: string;
  payments?: { id: string; method: string; amount: string; reference?: string | null; tendered?: string | null }[];
};

export type ReversalResult = {
  order_id: string;
  status: "voided" | "refunded";
  reversing_lines: { id: string; item_id: string; quantity: string; line_total: string; stock_after: string | null }[];
  reversing_payments: { id: string; method: string; amount: string; reference: string | null }[];
};

/** M15-T12: one subject currently being counted for wrong PINs. `who` is
 *  already resolved to a name by the server — a uuid in a list the owner is
 *  meant to act on is not information. */
export type PinLockoutRow = {
  id: string;
  scope: "pos_login" | "pos_device" | "manager_pin";
  who: string;
  failures: number;
  first_failed_at: string;
  last_failed_at: string;
  locked_until: string | null;
  locked_now: boolean;
};

export type CashMovementRow = {
  id: string;
  shift_id: string | null;
  staff_name: string | null;
  kind: "cash_in" | "petty_cash" | "supplier_payment" | "bank_drop";
  via: string;
  direction: "in" | "out";
  amount: string;
  reason: string;
  category: string | null;
  supplier_name: string | null;
  occurred_at: string;
};

// How a bill is built (M7-T4). Rates are fractions (0.11 = 11%).
export type PricingSettings = {
  tax_rate: string;
  tax_inclusive: boolean;
  service_charge_rate: string;
  service_before_tax: boolean;
  rounding_unit: string;
  rounding_mode: "nearest" | "up" | "down";
  discount_requires_pin: boolean;
  service_applies_to: OrderType[]; // M11-T3: where the service charge applies
  delivery_fee: string;                    // flat fee on delivery orders
  tax_label?: string;                      // till-5a: "PBJT" on the receipt
};
export type OrderType = "dine_in" | "takeaway" | "delivery" | "pickup";
export const ORDER_TYPE_LABEL: Record<OrderType, string> = {
  dine_in: "Makan di tempat",
  takeaway: "Bawa pulang",
  delivery: "Antar kurir kafe",
  pickup: "Ojol (GoFood/Grab)",   // till-9: an online-delivery app's driver collects it
};
export const ORDER_TYPE_LABEL_EN: Record<OrderType, string> = {
  dine_in: "Dine-in",
  takeaway: "Takeaway",
  delivery: "Cafe delivery",
  pickup: "Delivery app",
};
export function orderTypeLabel(kind: string, lang: "id" | "en" = "id"): string {
  const map = lang === "en" ? ORDER_TYPE_LABEL_EN : ORDER_TYPE_LABEL;
  return map[kind as OrderType] ?? kind;
}

// Customers (M8-T1). History is derived from orders by the API.
export type CustomerRow = {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  birthday: string | null;
  notes: string | null;
  is_active: boolean;
  visits: number;
  total_spent: string;
  last_visit: string | null;
  points_balance: number;
  created_at: string;
};

// Points programme (M8-T2).
export type LoyaltySettings = {
  is_active: boolean;
  rupiah_per_point: string;
  point_value: string;
  min_redeem_points: number;
};

export type PointsMovementRow = {
  id: string;
  points_delta: number;
  reason: "earn" | "redeem" | "adjust" | "reversal" | "expire";
  source_type: string | null;
  source_id: string | null;
  amount: string;
  notes: string | null;
  created_at: string;
};

// Promos (M8-T3).
export type PromoCondition = {
  kind: "date_range" | "day_of_week" | "time_window" | "min_spend" | "multiples";
  starts_at: string | null;
  ends_at: string | null;
  days_of_week: number[] | null;
  time_start: string | null;
  time_end: string | null;
  amount: string | null;
  quantity: string | null;
};

export type PromoRow = {
  id: string;
  name: string;
  kind: "percent_off" | "amount_off" | "bonus_item";
  value: string;
  item_id: string | null;
  bonus_item_id: string | null;
  bonus_quantity: string;
  max_per_order: number | null;
  is_active: boolean;
  created_at: string;
  conditions: PromoCondition[];
  applications: number;
  given_away: string;
};

// Vouchers (M8-T4).
export type VoucherRow = {
  id: string;
  code: string;
  kind: "percent_off" | "amount_off";
  value: string;
  max_discount: string | null;
  min_spend: string;
  starts_at: string | null;
  expires_at: string | null;
  max_uses: number;
  uses: number;
  batch_id: string | null;
  batch_name: string | null;
  is_active: boolean;
  created_at: string;
};
