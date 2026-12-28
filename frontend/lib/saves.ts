import { formatRupiah } from "@/lib/format";
import { getActiveLang } from "@/lib/i18n";
import type { What } from "@/lib/once";

// What a save is called when its form is gone: "Kas keluar Rp 50.000, es batu,".

const NAMES: [RegExp, string, string][] = [
  [/^POST .*\/void$/, "Pembatalan transaksi", "Void"],
  [/^POST .*\/refund$/, "Pengembalian uang", "Refund"],
  [/^POST \/pos\/cash$/, "Catatan kas", "Cash entry"],
  [/^POST \/pos\/shift\/open$/, "Buka shift", "Opening the shift"],
  [/^POST \/pos\/shift\/close$/, "Tutup shift", "Closing the shift"],
  [/^POST .*\/reprint$/, "Cetak ulang", "Reprint"],
  [/^POST .*\/points\/adjust$/, "Perubahan poin", "Points change"],
  [/^POST .*\/customers$/, "Pelanggan baru", "New customer"],
  [/^POST \/api\/expenses$/, "Pengeluaran", "Expense"],
  [/^POST \/api\/expenses\/[^/]+\/cancel$/, "Pembatalan pengeluaran", "Cancelling the expense"],
  [/^POST \/api\/receipts\/confirm$/, "Nota belanja", "Supplier receipt"],
  [/^POST \/api\/backdated-sales$/, "Penjualan dari nota kertas", "Sale from paper slip"],
  [/^POST \/api\/goods-receipts$/, "Barang masuk", "Goods received"],
  [/^POST \/api\/purchase-orders$/, "Pesanan ke supplier", "Purchase order"],
  [/^POST \/api\/items$/, "Barang baru", "New item"],
  [/^POST \/auth\/staff$/, "Staf baru", "New staff member"],
  [/^POST \/api\/vouchers$/, "Voucher baru", "New voucher"],
  [/^POST \/api\/promos$/, "Promo baru", "New promo"],
  [/^POST \/api\/catalog-import/, "Impor katalog", "Catalog import"],
];
const KINDS: Record<string, [string, string]> = {
  cash_in: ["Kas masuk", "Cash in"],
  petty_cash: ["Kas keluar", "Petty cash"],
  supplier_payment: ["Bayar supplier", "Supplier payment"],
  bank_drop: ["Setor bank", "Bank drop"],
};
/** The screen shows these for itself, nobody waits for them, or the server does
 *  not remember them (links and printers). */
const NOT_SAID = /\/printers\/|\/pos-pairing|\/menu-link$|\/receipts\/scan$|\/print-jobs\/[^/]+\/(?!reprint)|\/alerts\/|\/receipt-choice$|\/complete-onboarding$|\/open-orders\/|\/tickets\//;
export const silent = (key: string) => NOT_SAID.test(key);

/** What is kept of a save to be able to name it: these fields and no others, so
 *  never a PIN. A phone number typed into one of them stays out as well. */
export function whatOf(body: unknown): What | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const b = body as Record<string, unknown>;
  const words = [b.reason, b.description, b.name, b.supplier, b.batch_name, b.code, b.note, b.notes, b.category].find((v) => typeof v === "string" && v.trim());
  const clean = typeof words === "string" ? words.trim().replace(/\+?\d(?:[\s().-]*\d){8,}/g, "…") : undefined;
  const amount = [b.amount, b.counted_cash, b.opening_float, b.total_amount].find((v) => v !== undefined && v !== null && v !== "");
  const what: What = {
    ...(typeof b.kind === "string" && b.kind in KINDS ? { kind: b.kind } : {}),
    ...(amount !== undefined && Number.isFinite(Number(amount)) ? { amount: Number(amount) } : {}),
    ...(Number(b.points_delta) ? { points: Number(b.points_delta) } : {}),
    ...(clean ? { name: clean.length > 40 ? `${clean.slice(0, 39).trimEnd()}…` : clean } : {}),
  };
  return Object.keys(what).length ? what : undefined;
}

/** The name in a sentence. It ends in a comma when more than the kind is known:
 *  "Kas keluar Rp 50.000, es batu, pukul 07.46 …", but "Cetak ulang pukul 07.46 …". */
export function nameOf(m: { key: string; what?: What }, en: boolean): string {
  const { kind, amount, points, name } = m.what ?? {};
  const [id, english] = (kind && KINDS[kind]) || NAMES.find(([re]) => re.test(m.key))?.slice(1) || ["Perubahan", "Change"];
  const label = m.key.endsWith("/shift/close") ? (en ? ", counted" : ", uang dihitung") : m.key.endsWith("/shift/open") ? (en ? ", opening float" : ", modal") : "";
  const parts = [
    `${en ? english : id}${amount !== undefined ? `${label} ${formatRupiah(amount, en ? "en" : "id")}` : ""}${points ? ` ${points > 0 ? "+" : ""}${points}` : ""}`,
    ...(name ? [name] : []),
  ];
  return m.what ? `${parts.join(", ")},` : parts[0];
}

/** "14.32", with the date behind it when that was another day. */
export function whenAt(iso: string): string {
  const [at, en] = [new Date(iso), getActiveLang() === "en"];
  const time = at.toLocaleTimeString(en ? "en-GB" : "id-ID", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (at.toDateString() === new Date().toDateString()) return time;
  return `${time} (${at.toLocaleDateString(en ? "en-GB" : "id-ID", { day: "numeric", month: "short" })})`;
}
