// Shared shapes and small helpers for the till, the kitchen and the QR menu
// (svc-6..8). Money and quantities stay strings straight from the API
// (numeric(12,2) / numeric(12,3)); they become numbers only to be drawn.

import type { Modifier, ModifierGroup, Variant } from "@/lib/choices";
import { timeLabel } from "@/lib/dates";
import { getActiveLang, type Lang } from "@/lib/i18n";
import { bareTable } from "@/lib/table-name";

export type PosItem = {
  id: string;
  name: string;
  unit: string;
  current_stock: string;
  sell_price: string;
  reorder_threshold: string;
  variants: Variant[];
  modifier_groups: ModifierGroup[];
  made_to_order: boolean;
  menu_category?: string | null; // till-10: the section it is listed under
  available?: boolean; // can still be ordered; not sent by an older server (lib/still-there.ts)
  left?: string | null; // counted: what is left after what open tables were already sent
};

/* till-10: menu sections. The owner names them; these are offered first and
 * set the order a menu is read in. Anything else follows alphabetically, and
 * products not sorted yet come last under "Lainnya". */
export const MENU_CATEGORY_SUGGESTIONS = ["Kopi", "Non-kopi", "Makanan", "Camilan", "Dessert"];
export const MENU_CATEGORY_SUGGESTIONS_EN = ["Coffee", "Non-coffee", "Food", "Snacks", "Dessert"];
export const MENU_CATEGORY_UNSORTED = "Lainnya";
export const MENU_CATEGORY_UNSORTED_EN = "Other";

export function menuCategorySuggestionsFor(lang: Lang = getActiveLang()): string[] {
  return lang === "en" ? MENU_CATEGORY_SUGGESTIONS_EN : MENU_CATEGORY_SUGGESTIONS;
}

export function menuCategoryUnsortedFor(lang: Lang = getActiveLang()): string {
  return lang === "en" ? MENU_CATEGORY_UNSORTED_EN : MENU_CATEGORY_UNSORTED;
}

/** One section, one name in the books: the Indonesian one, whichever language
 *  it was typed in. A section the owner named is kept as it is. */
export function menuCategoryKey(name: string): string {
  const said = name.trim().toLowerCase();
  const i = [MENU_CATEGORY_SUGGESTIONS, MENU_CATEGORY_SUGGESTIONS_EN]
    .map((list) => list.findIndex((c) => c.toLowerCase() === said))
    .find((n) => n !== -1);
  return i === undefined ? name.trim() : MENU_CATEGORY_SUGGESTIONS[i];
}

/** The same section as the screen's language calls it. */
export function menuCategoryLabel(name: string, lang: Lang = getActiveLang()): string {
  const i = MENU_CATEGORY_SUGGESTIONS.indexOf(menuCategoryKey(name));
  return i === -1 ? name.trim() : menuCategorySuggestionsFor(lang)[i];
}

export function groupByCategory<T extends { menu_category?: string | null }>(
  items: T[],
  lang: Lang = getActiveLang()
): { name: string; items: T[] }[] {
  const locale = lang === "en" ? "en-US" : "id-ID";
  const unsorted = menuCategoryUnsortedFor(lang);
  const suggestions = menuCategorySuggestionsFor(lang);
  const groups = new Map<string, { name: string; items: T[] }>();
  for (const item of items) {
    const name = menuCategoryLabel(item.menu_category ?? "", lang) || unsorted;
    const key = name.toLocaleLowerCase(locale);
    if (!groups.has(key)) groups.set(key, { name, items: [] });
    groups.get(key)!.items.push(item);
  }
  const rank = (name: string) => {
    const key = name.toLocaleLowerCase(locale);
    if (key === unsorted.toLocaleLowerCase(locale)) return 1000;
    const i = suggestions.findIndex((s) => s.toLocaleLowerCase(locale) === key);
    if (i !== -1) return i;
    const j = MENU_CATEGORY_SUGGESTIONS.findIndex((s) => s.toLocaleLowerCase("id-ID") === key);
    return j === -1 ? 100 : j;
  };
  return [...groups.values()].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, locale));
}

export type PrepState = "new" | "preparing" | "ready" | "done";

export type ActiveLine = {
  name: string;
  size: string | null;
  quantity: string;
  modifiers: string[];
  notes: string | null;
  line_total: string | null;
  item_id: string | null;
  variant_id: string | null;
  modifier_ids: string[];
  done: boolean;
  uid: string | null;              // bill-1: the line's identity on an open order
  sent_batch: number | null;       // bill-1: which send it went out in; null = not sent yet
  from_guest: boolean;             // bill-2: a guest added it from the QR menu
  guest_name: string | null;
  line_discount?: string;          // the cashier's, off this line; `line_total` is before it
  discount_approved?: boolean;     // a manager's PIN came with it when it was sent
};

/** A free item a promo adds. Its list price is in the subtotal, and the promo takes it off again. */
export type BonusLine = { item_id: string; name: string; size: string | null; quantity: string; unit_price: string; promo_name: string };

/** A free item a promo would add, but it is sold out. */
export type FreeOut = { name: string; quantity: string; promo_name: string };

/** A promo the bill is too small for. */
export type PromoShort = { name: string; min_spend: string };

export type CancelledLine = { name: string; size: string | null; quantity: string; modifiers: string[]; sent_batch: number; reason: string; at: string };

export type PriceChange = { name: string; was: string | null; now: string | null };

/** One order the counter still owes somebody (GET /pos/active-orders). */
export type ActiveOrder = {
  id: string;
  code: string;
  number: string;
  source: "pos" | "menu";
  status: string;
  payment: "unpaid" | "paid" | "cancelled" | "reversed";
  prep: PrepState | null;
  order_type: string;
  table_label: string | null;
  guest_name: string | null;
  note: string | null;
  placed_at: string;
  paid_at: string | null;
  prep_since: string | null;
  total: string;
  // Not sent by a server from before these existed.
  subtotal?: string;
  discount_total?: string;
  promo_total?: string;
  bonus?: BonusLine[];
  bonus_out?: FreeOut[];
  promos_short?: PromoShort[];
  nota_total?: string | null;      // what the last bill printed for the table says
  nota_promos?: string[];          // the promos that were on it, by name
  is_estimate: boolean;
  rev: number;
  staff_name: string | null;
  lines: ActiveLine[];
  parent_id: string | null;
  parent_code: string | null;
  price_changes: PriceChange[];
  print_jobs: {
    job_id: string;
    kind: string;
    printer: "front" | "kitchen";
    status: "pending" | "held" | "sending" | "uncertain" | "delivered" | "printed" | "failed" | "cancelled";
    reprints: number;
    batch: number | null;
    moved?: boolean; // a PINDAH MEJA slip; an older server does not say
  }[];
  order_no: string;
  service_date: string | null;
  batch_no: number;
  external_ref: string | null;
  previous_day: boolean;
  sent_batches: number;            // bill-1
  unsent_count: number;            // lines not sent yet
  cancelled_lines: CancelledLine[];
};

/** A dine-in order with a table is that table's open bill (bill-1): sent to the
 *  Bar/Dapur as it grows, paid once when the table leaves. */
export const isTableBill = (o: { order_type: string; table_label: string | null }) =>
  o.order_type === "dine_in" && !!(o.table_label ?? "").trim();

/** What the counter must still do for an unpaid order. */
/** "Meja 7", "meja  7" and "7" are one table: the server's own rule (table_key in bills.py). */
const tableKey = (label: string | null) =>
  bareTable(label).toLowerCase().replace(/\s+/g, " ");
export const sameTable = (a: string | null, b: string | null) => tableKey(a) === tableKey(b);

export const needsSending = (o: ActiveOrder) => o.payment === "unpaid" && isTableBill(o) && o.unsent_count > 0;

export const PRINT_KIND_LABEL: Record<string, string> = {
  receipt: "Struk",
  nota: "Nota meja",
  bar_ticket: "Slip bar",
  kitchen_ticket: "Slip dapur",
  bar_cancel: "Batal bar",
  kitchen_cancel: "Batal dapur",
};
export const PRINT_KIND_LABEL_EN: Record<string, string> = {
  receipt: "Receipt",
  nota: "Table bill",
  bar_ticket: "Bar slip",
  kitchen_ticket: "Kitchen slip",
  bar_cancel: "Bar void",
  kitchen_cancel: "Kitchen void",
};
export function printKindLabel(kind: string, lang: Lang = getActiveLang(), moved = false): string {
  if (moved) return lang === "en" ? "Table moved" : "Pindah meja";
  return (lang === "en" ? PRINT_KIND_LABEL_EN[kind] : PRINT_KIND_LABEL[kind]) ?? kind;
}

export type KitchenLine = {
  name: string;
  quantity: string;
  modifiers: string[];
  notes: string | null;
  line_id: string | null;
  item_name: string;
  size: string | null;
  done: boolean;
};

export type KitchenTicket = {
  order_id: string;
  code: string;
  source: string;
  order_type: string;
  table_label: string | null;
  guest_name: string | null;
  note: string | null;
  delivery_address: string | null;
  /** When the kitchen got it: paid, or (a table's bill) sent. */
  sold_at: string;
  state: PrepState;
  state_since: string | null;
  lines: KitchenLine[];
  parent_code: string | null;
  order_no: string;
  batch_no: number;
  status: string;
  reversal_reason: string | null;
  reversed_by: string | null;
  reversed_at: string | null;
  state_by: string | null;
  /** A table pays when it leaves. Missing (an older server) = paid. */
  paid?: boolean;
  /** The order itself; a bill's later sends have an `order_id` of their own. */
  bill_id?: string | null;
  /** A cancellation of one item: the rest of the order is still to be made. */
  item_only?: boolean;
};

export type KitchenBoard = {
  server_time: string;
  language_preference?: string;
  timezone?: string | null;
  tickets: KitchenTicket[];
  cancellations: KitchenTicket[];
  history: KitchenTicket[];
};

export const PREP_LABEL: Record<PrepState, string> = {
  new: "Baru",
  preparing: "Disiapkan",
  ready: "Siap diambil",
  done: "Diserahkan",
};
export const PREP_LABEL_EN: Record<PrepState, string> = {
  new: "New",
  preparing: "Preparing",
  ready: "Ready",
  done: "Handed over",
};
export function prepLabel(state: PrepState, lang: Lang = getActiveLang()): string {
  return lang === "en" ? PREP_LABEL_EN[state] : PREP_LABEL[state];
}

export const SOURCE_LABEL: Record<string, string> = { pos: "Kasir", menu: "QR" };
export const SOURCE_LABEL_EN: Record<string, string> = { pos: "POS", menu: "QR" };
export function sourceLabel(source: string, lang: Lang = getActiveLang()): string {
  return (lang === "en" ? SOURCE_LABEL_EN[source] : SOURCE_LABEL[source]) ?? source;
}

/* till-9: three ways an order leaves the counter at Poernama. "pickup" is an
 * online-delivery order (GoFood, GrabFood, ShopeeFood) that the app's driver
 * collects: the customer paid the app, the app owes the café. "delivery" (the
 * café's own courier, with an address and a fee) is no longer offered at the
 * till; older orders keep their name. */
export const SERVICE_LABEL: Record<string, string> = {
  dine_in: "Makan di sini",
  takeaway: "Bawa pulang",
  pickup: "Ojol",
  delivery: "Antar kurir kafe",
};
export const SERVICE_LABEL_EN: Record<string, string> = {
  dine_in: "Dine-in",
  takeaway: "Takeaway",
  pickup: "Delivery app",
  delivery: "Cafe delivery",
};
export function serviceLabel(orderType: string, lang: Lang = getActiveLang()): string {
  return (lang === "en" ? SERVICE_LABEL_EN[orderType] : SERVICE_LABEL[orderType]) ?? orderType;
}

/** A payment's name on a receipt; an ojol order paid in the app says so (till-9). */
export function paymentLabel(p: { method: string; reference?: string | null }, lang: Lang = getActiveLang()): string {
  if (lang === "en") {
    if (p.method === "other" && p.reference === "ojol") return "Paid in app";
    return (
      { cash: "Cash", qris: "QRIS", points: "Points", transfer: "Transfer", card: "Card", ewallet: "E-wallet", other: "Other" } as Record<
        string,
        string
      >
    )[p.method] ?? p.method.toUpperCase();
  }
  if (p.method === "other" && p.reference === "ojol") return "Dibayar aplikasi";
  return ({ cash: "Tunai", qris: "QRIS", points: "Poin", transfer: "Transfer", card: "Kartu", ewallet: "E-wallet", other: "Lainnya" } as Record<string, string>)[p.method] ?? p.method.toUpperCase();
}

/** One line under each choice at the till, so nobody has to guess. */
export const SERVICE_HINT: Record<string, string> = {
  dine_in: "diantar ke meja",
  takeaway: "dibungkus",
  pickup: "GoFood · Grab",
};
export const SERVICE_HINT_EN: Record<string, string> = {
  dine_in: "served to table",
  takeaway: "packed to go",
  pickup: "GoFood · Grab",
};
export function serviceHint(orderType: string, lang: Lang = getActiveLang()): string | undefined {
  return lang === "en" ? SERVICE_HINT_EN[orderType] : SERVICE_HINT[orderType];
}

/** A reference a device invents once per submission, so a retry is the same
 *  submission (svc-2). 20 url-safe characters. */
/** How an order is named out loud and on paper (prt-1). Dine-in with a table:
 *  "MEJA 7" first, "Pesanan 042" under it. Anything else: "PESANAN 042".
 *  A paid addition keeps its original's number and says which batch it is. The
 *  ojol app's own order code is shown beside the local number, never instead of it. */
export type Identity = {
  order_type: string;
  table_label: string | null;
  order_no: string;
  batch_no?: number | null;
  external_ref?: string | null;
};

export function orderHeading(o: Identity, lang: Lang = getActiveLang()): { main: string; sub: string | null } {
  const en = lang === "en";
  const batch = o.batch_no ? `${en ? "Add-on" : "Tambahan"} ${o.batch_no}` : null;
  const table = bareTable(o.table_label);
  const code = o.external_ref ? `${en ? "Code" : "Kode"} ${o.external_ref}` : null;
  if (o.order_type === "dine_in" && table) {
    return {
      main: `${en ? "TABLE" : "MEJA"} ${table.toUpperCase()}`,
      sub: [`${en ? "Order" : "Pesanan"} ${o.order_no}`, batch, code].filter(Boolean).join(" · "),
    };
  }
  return { main: `${en ? "ORDER" : "PESANAN"} ${o.order_no}`, sub: [batch, code].filter(Boolean).join(" · ") || null };
}

/** "Pesanan 042" / "Pesanan 042 · Tambahan 1", for sentences and toasts. */
export function orderLabel(o: Identity, lang: Lang = getActiveLang()): string {
  if (lang === "en") return `Order ${o.order_no}${o.batch_no ? ` · Add-on ${o.batch_no}` : ""}`;
  return `Pesanan ${o.order_no}${o.batch_no ? ` · Tambahan ${o.batch_no}` : ""}`;
}

/** "PBJT 10% (termasuk)" — the tax by the name and rate the café set
 *  (till-5a), the same words the printed receipt uses. */
export function taxLineLabel(
  label: string | null | undefined,
  rate: string | number | null | undefined,
  inclusive: boolean,
  lang: Lang = getActiveLang()
): string {
  const en = lang === "en";
  const pct = Math.round(Number(rate ?? 0) * 100 * 100) / 100;
  const pctStr = en ? String(pct) : String(pct).replace(".", ",");
  const fallback = en ? "Tax" : "Pajak";
  const raw = (label ?? fallback).trim() || fallback;
  const name = en && raw.toLowerCase() === "pajak" ? "Tax" : raw;
  const base = `${name} ${pctStr}%`;
  return inclusive ? `${base} (${en ? "incl." : "termasuk"})` : base;
}

/** "Matcha Latte · Standar": a size is written whenever the server sends one,
 *  which it does exactly when the product has sizes (svc-4, till-5a). */
export function withSize(name: string, size: string | null | undefined): string {
  return size ? `${name} · ${size}` : name;
}

/** Notes a cashier is likely to be handed for a bill: the exact amount, then
 *  the next round amounts above it. */
export function quickCash(due: number): number[] {
  const out = [due];
  for (const step of [10000, 20000, 50000, 100000]) {
    const v = Math.ceil(due / step) * step;
    if (v > due && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 4);
}

export function serviceDateLabel(isoDate: string | null, lang: Lang = getActiveLang()): string {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(lang === "en" ? "en-US" : "id-ID", { day: "numeric", month: "short" });
}

export function newRef(): string {
  const bytes = new Uint8Array(15);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_"[b % 64]).join("").slice(0, 20);
}

/** Whole minutes since `iso`, measured against a clock that may be the server's. */
export function minutesSince(iso: string, now: number = Date.now()): number {
  return Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60000));
}

export function waitLabel(minutes: number, lang: Lang = getActiveLang()): string {
  if (lang === "en") {
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes}m`;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  if (minutes < 1) return "baru saja";
  if (minutes < 60) return `${minutes} mnt`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} j ${m} mnt` : `${h} jam`;
}

export function clockTime(iso: string, lang: Lang = getActiveLang()): string {
  return timeLabel(new Date(iso), undefined, lang);
}

export function lineSummary(
  lines: { name: string; size: string | null; quantity: string }[],
  max = 2,
  lang: Lang = getActiveLang()
): string {
  const parts = lines.slice(0, max).map((l) => `${Number(l.quantity)}× ${l.size ? `${l.name} ${l.size}` : l.name}`);
  const rest = lines.length - max;
  return rest > 0 ? `${parts.join(", ")} +${rest} ${lang === "en" ? "more" : "lagi"}` : parts.join(", ");
}

export type { Modifier, ModifierGroup, Variant };
