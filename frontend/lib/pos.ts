// Shared shapes and small helpers for the till, the kitchen and the QR menu
// (svc-6..8). Money and quantities stay strings straight from the API
// (numeric(12,2) / numeric(12,3)); they become numbers only to be drawn.

import type { Modifier, ModifierGroup, Variant } from "@/lib/choices";
import { getActiveLang, type Lang } from "@/lib/i18n";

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

export function groupByCategory<T extends { menu_category?: string | null }>(
  items: T[],
  lang: Lang = getActiveLang()
): { name: string; items: T[] }[] {
  const locale = lang === "en" ? "en-US" : "id-ID";
  const unsorted = menuCategoryUnsortedFor(lang);
  const suggestions = menuCategorySuggestionsFor(lang);
  const groups = new Map<string, { name: string; items: T[] }>();
  for (const item of items) {
    const name = item.menu_category?.trim() || unsorted;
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
};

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
export const needsSending = (o: ActiveOrder) => o.payment === "unpaid" && isTableBill(o) && o.unsent_count > 0;

export const PRINT_KIND_LABEL: Record<string, string> = {
  receipt: "Struk",
  nota: "Nota meja",
  bar_ticket: "Slip bar",
  kitchen_ticket: "Slip dapur",
  bar_cancel: "Batal bar",
  kitchen_cancel: "Batal dapur",
};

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
};

export type KitchenBoard = {
  server_time: string;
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

export const SOURCE_LABEL: Record<string, string> = { pos: "Kasir", menu: "QR" };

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

/** A payment's name on a receipt; an ojol order paid in the app says so (till-9). */
export function paymentLabel(p: { method: string; reference?: string | null }): string {
  if (p.method === "other" && p.reference === "ojol") return "Dibayar aplikasi";
  return ({ cash: "Tunai", qris: "QRIS", points: "Poin", transfer: "Transfer", card: "Kartu", ewallet: "E-wallet", other: "Lainnya" } as Record<string, string>)[p.method] ?? p.method.toUpperCase();
}

/** One line under each choice at the till, so nobody has to guess. */
export const SERVICE_HINT: Record<string, string> = {
  dine_in: "diantar ke meja",
  takeaway: "dibungkus",
  pickup: "GoFood · Grab",
};

/** A reference a device invents once per submission, so a retry is the same
 *  submission (svc-2). 20 url-safe characters. */
/** How an order is named out loud and on paper (prt-1). Dine-in with a table:
 *  "MEJA 7" first, "Pesanan 042" under it. Anything else: "PESANAN 042".
 *  A paid addition keeps its original's number and says which batch it is. A
 *  driver's reference is shown beside the local number, never instead of it. */
export type Identity = {
  order_type: string;
  table_label: string | null;
  order_no: string;
  batch_no?: number | null;
  external_ref?: string | null;
};

export function orderHeading(o: Identity): { main: string; sub: string | null } {
  const batch = o.batch_no ? `Tambahan ${o.batch_no}` : null;
  const table = (o.table_label ?? "").trim().replace(/^meja\s*/i, "");
  const driver = o.external_ref ? `Driver ${o.external_ref}` : null;
  if (o.order_type === "dine_in" && table) {
    return { main: `MEJA ${table.toUpperCase()}`, sub: [`Pesanan ${o.order_no}`, batch, driver].filter(Boolean).join(" · ") };
  }
  return { main: `PESANAN ${o.order_no}`, sub: [batch, driver].filter(Boolean).join(" · ") || null };
}

/** "Pesanan 042" / "Pesanan 042 · Tambahan 1", for sentences and toasts. */
export function orderLabel(o: Identity): string {
  return `Pesanan ${o.order_no}${o.batch_no ? ` · Tambahan ${o.batch_no}` : ""}`;
}

/** "PBJT 10% (termasuk)" — the tax by the name and rate the café set
 *  (till-5a), the same words the printed receipt uses. */
export function taxLineLabel(label: string | null | undefined, rate: string | number | null | undefined, inclusive: boolean): string {
  const pct = Math.round(Number(rate ?? 0) * 100 * 100) / 100;
  const base = `${(label ?? "Pajak").trim() || "Pajak"} ${String(pct).replace(".", ",")}%`;
  return inclusive ? `${base} (termasuk)` : base;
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

export function serviceDateLabel(isoDate: string | null): string {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("id-ID", { day: "numeric", month: "short" });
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

export function waitLabel(minutes: number): string {
  if (minutes < 1) return "baru saja";
  if (minutes < 60) return `${minutes} mnt`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} j ${m} mnt` : `${h} jam`;
}

export function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
}

export function lineSummary(lines: { name: string; size: string | null; quantity: string }[], max = 2): string {
  const parts = lines.slice(0, max).map((l) => `${Number(l.quantity)}× ${l.size ? `${l.name} ${l.size}` : l.name}`);
  const rest = lines.length - max;
  return rest > 0 ? `${parts.join(", ")} +${rest} lagi` : parts.join(", ");
}

export type { Modifier, ModifierGroup, Variant };
