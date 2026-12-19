"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { orderTypeLabel, type OrderType } from "@/lib/types";
import { orderHeading, orderLabel, paymentLabel, serviceDateLabel, taxLineLabel, withSize } from "@/lib/pos";
import { Wordmark } from "@/components/Wordmark";
import { FormHint, missingText } from "@/components/FormHint";
import { ReceiptChoiceSheet } from "@/components/pos/ReceiptChoice";
import { IconChevronLeft, IconPrinter } from "@/components/icons";

export type Receipt = {
  order_id: string;
  number: string;
  business_name: string;
  staff_name: string | null;
  customer_name: string | null;
  points_earned: number;
  points_redeemed: number;
  status: string;
  order_type: string;
  table_label: string | null;
  delivery_address: string | null;
  delivery_fee: string;
  sold_at: string;
  lines: {
    name: string;
    variant: string | null;
    size?: string | null; // till-5a: written only when the product has sizes
    quantity: string;
    unit_price: string;
    line_total: string;
    modifiers: { name: string; price_delta: string }[];
    notes: string | null;
  }[];
  subtotal: string;
  discount_total: string;
  promo_total: string;
  promo_names: string[];
  voucher_total: string;
  voucher_code: string | null;
  service_charge: string;
  tax_total: string;
  tax_inclusive: boolean;
  tax_label?: string;
  tax_rate?: string;
  rounding: string;
  total: string;
  payments: { method: string; amount: string; reference?: string | null; tendered?: string | null }[];
  business_address?: string | null;
  business_phone?: string | null;
  business_instagram?: string | null;
  business_logo?: boolean; // till-12: the café prints its wordmark
  receipt_footer?: string | null; // till-12: the café's own closing line
  language_preference?: string;
  parent_number?: string | null;
  order_no: string;
  service_date: string | null;
  batch_no: number;
  external_ref: string | null;
};

/** One row of the recent-sales list (M15-T11): enough to recognise the sale
 *  across the counter without opening it. */
type OrderRow = {
  id: string;
  number: string;
  order_no: string;
  service_date: string | null;
  sold_at: string;
  status: string;
  order_type: string;
  total: string;
  line_count: number;
  staff_name: string | null;
  customer_name: string | null;
  table_label: string | null;
};

type OrdersPage = { total: number; rows: OrderRow[] };

type ReversalResult = {
  order_id: string;
  status: string;
  reversing_lines: { id: string; item_id: string; quantity: string; line_total: string; stock_after: string | null }[];
  reversing_payments: { id: string; method: string; amount: string; reference: string | null }[];
};


/** M15-T11 — the screen that was missing.
 *
 *  `POST /pos/orders/{id}/void` and `/refund` have existed and been tested since
 *  M3-T4, and M15-T7 gave them a manager role and an audit trail, but nothing in
 *  the app ever called them: a sale rung up wrong needed a developer. Three
 *  steps, in the order a cashier thinks in — find it, look at it, reverse it.
 *
 *  The list is today's business day only (the server decides, M15-T4). A mistake
 *  found after the shift closed is the owner's job on the dashboard. */
export function TransactionsView({
  token,
  onReversed,
  whatsappLive = false,
}: {
  token: string | null;
  onReversed: () => void;
  whatsappLive?: boolean;
}) {
  const { lang, isEn, t } = useLang();
  // till-5b: a customer who comes back for a receipt, on paper or as a QR.
  const [asking, setAsking] = useState<Receipt | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rows, setRows] = useState<OrderRow[] | null>(null);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<Receipt | null>(null);
  const [mode, setMode] = useState<"void" | "refund" | null>(null);
  const [restock, setRestock] = useState(true);
  const [pin, setPin] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ result: ReversalResult; receipt: Receipt } | null>(null);
  const [printing, setPrinting] = useState<Receipt | null>(null);

  const load = useCallback(
    (q: string) => {
      api<OrdersPage>(`/pos/orders?q=${encodeURIComponent(q)}`, { token })
        .then((page) => setRows(page.rows))
        .catch((e: unknown) => {
          setRows([]);
          setError(e instanceof ApiError ? e.detail : t("Tidak bisa memuat transaksi.", "Could not load transactions."));
        });
    },
    [token, t]
  );
  useEffect(() => {
    const id = setTimeout(() => load(query), query ? 250 : 0);
    return () => clearTimeout(id);
  }, [load, query]);

  async function openOrder(row: OrderRow) {
    setError(null);
    try {
      setOpen(await api<Receipt>(`/pos/orders/${row.id}/receipt`, { token }));
      setMode(null);
      setPin("");
      setNote("");
      setRestock(true);
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : t("Tidak bisa membuka struk.", "Could not open receipt."));
    }
  }

  async function submit() {
    if (!open || !mode) return;
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { manager_pin: pin, note: note.trim() || null };
      if (mode === "refund") body.restock = restock;
      const result = await api<ReversalResult>(`/pos/orders/${open.order_id}/${mode}`, { body, token });
      const receipt = await api<Receipt>(`/pos/orders/${open.order_id}/receipt`, { token });
      setDone({ result, receipt });
      setOpen(null);
      setMode(null);
      setPin("");
      onReversed();
      load(query);
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : t("Gagal memproses — coba lagi.", "Could not process — please try again."));
    } finally {
      setBusy(false);
    }
  }

  const time = (iso: string) =>
    new Date(iso).toLocaleTimeString(isEn ? "en-GB" : "id-ID", { hour: "2-digit", minute: "2-digit", hour12: false });

  return (
    <div>
      <div className="glass-card px-5 pb-6 pt-5 sm:px-6">
        {open && !done ? (
          /* till-6: a header row like the rest of the till — a 44 px back button
             beside what is open — instead of a bare arrow floating above it. */
          <div className="-ml-2 flex items-center gap-2">
            <button
              onClick={() => setOpen(null)}
              aria-label={t("Kembali ke daftar transaksi", "Back to transactions")}
              title={t("Kembali ke daftar transaksi", "Back to transactions")}
              className="icon-btn ink-soft h-11 w-11 shrink-0 rounded-full"
            >
              <IconChevronLeft className="h-5 w-5" />
            </button>
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-[21px] font-semibold tracking-[-0.02em]">{orderLabel(open, lang)}</h1>
              <p className="ink-soft truncate text-[13px] tabular-nums">
                {time(open.sold_at)}
                {open.staff_name ? ` · ${open.staff_name}` : ""}
                {open.customer_name ? ` · ${t("untuk", "for")} ${open.customer_name}` : ""}
                <span className="ink-faint"> · Ref {open.number}</span>
              </p>
            </div>
            <p className="shrink-0 text-[21px] font-semibold tabular-nums tracking-[-0.02em]">{formatRupiah(open.total)}</p>
          </div>
        ) : (
          <div>
            <h1 className="text-[21px] font-semibold tracking-[-0.02em]">{t("Riwayat transaksi hari ini", "Today's transactions")}</h1>
            <p className="ink-soft mt-0.5 text-sm">
              {t(
                "Salah pencet setelah dibayar? Buka transaksinya, lalu batalkan atau kembalikan. Perlu PIN pemilik atau manajer. Pesanan yang belum dibayar dibatalkan dari Pesanan aktif.",
                "Mistake after payment? Open the transaction to void or refund it with an owner or manager PIN. Unpaid orders are cancelled from Active orders."
              )}
            </p>
          </div>
        )}

        {error && <p className="mt-3 text-sm text-[color:var(--bad)]">{error}</p>}

        {/* 3 — what happened */}
        {done ? (
          <div className="mt-4">
            <div
              className="rounded-3xl px-5 py-4"
              style={{ background: "var(--good-bg)", color: "var(--good)" }}
            >
              <p className="text-lg font-bold">
                {done.result.status === "voided" ? t("Transaksi dibatalkan", "Transaction voided") : t("Uang dikembalikan", "Payment refunded")}
              </p>
              <p className="text-sm">
                {orderLabel(done.receipt, lang)} · #{done.receipt.number} · {formatRupiah(done.receipt.total)}
                {done.result.reversing_lines.some((l) => l.stock_after !== null)
                  ? t(" · stok sudah dikembalikan", " · stock returned")
                  : t(" · stok tidak dikembalikan", " · stock not returned")}
              </p>
            </div>
            <div className="mt-4 flex gap-3">
              <button onClick={() => setPrinting(done.receipt)} className="btn-quiet flex-1 py-3">
                <IconPrinter className="h-[18px] w-[18px]" /> {t("Cetak struk", "Print receipt")}
              </button>
              <button
                onClick={() => {
                  setDone(null);
                  load(query);
                }}
                className="btn-accent flex-1 py-3"
              >
                {t("Selesai", "Done")}
              </button>
            </div>
          </div>
        ) : open ? (
          /* 2 — look at it, then choose */
          <div className="mt-4">
            <div className="surface-inset rounded-2xl px-4 py-3">
              <ul className="space-y-0.5 text-sm">
                {open.lines
                  .filter((l) => Number(l.quantity) > 0)
                  .map((l, i) => (
                    <li key={i} className="flex justify-between gap-3">
                      <span className="min-w-0 truncate">
                        {formatQty(l.quantity)}× {withSize(l.name, l.size)}
                      </span>
                      <span className="tabular-nums">{formatRupiah(l.line_total)}</span>
                    </li>
                  ))}
              </ul>
            </div>

            {open.status === "completed" && (
              <button
                onClick={() => {
                  setNotice(null);
                  setAsking(open);
                }}
                className="btn-quiet mt-3 w-full py-3 text-sm"
              >
                {t("Struk pelanggan — kertas atau QR", "Customer receipt — paper or QR")}
              </button>
            )}
            {notice && <p className="notice notice-good mt-3 text-sm">{notice}</p>}
            {open.status !== "completed" ? (
              <p className="surface-inset rounded-2xl mt-4 px-4 py-6 text-center text-sm">
                {isEn
                  ? `This transaction has already been ${open.status === "voided" ? "voided" : "refunded"} and cannot be reversed again.`
                  : `Transaksi ini ${open.status === "voided" ? "sudah dibatalkan" : "sudah dikembalikan"} — tidak bisa dibalik lagi.`}
              </p>
            ) : (
              <>
                <div className="mt-4 grid grid-cols-2 gap-3">
                  <button
                    onClick={() => setMode("void")}
                    className={`rounded-2xl px-4 py-3 text-sm font-semibold ${mode === "void" ? "btn-accent" : "btn-quiet"}`}
                  >
                    {t("Batalkan", "Void")}
                    <span className="ink-faint block text-[11px] font-normal">
                      {t("salah pencet, barang belum diambil", "wrong entry, items not handed out")}
                    </span>
                  </button>
                  <button
                    onClick={() => setMode("refund")}
                    className={`rounded-2xl px-4 py-3 text-sm font-semibold ${mode === "refund" ? "btn-accent" : "btn-quiet"}`}
                  >
                    {t("Kembalikan", "Refund")}
                    <span className="ink-faint block text-[11px] font-normal">
                      {t("uang dikembalikan ke pembeli", "money returned to customer")}
                    </span>
                  </button>
                </div>

                {mode && (
                  <div className="mt-4 space-y-3">
                    {mode === "refund" && (
                      <label className="surface-inset rounded-2xl flex items-center justify-between gap-3 rounded-2xl px-4 py-3 text-sm">
                        <span>
                          {t("Barang kembali ke stok", "Return items to stock")}
                          <span className="ink-faint block text-[11px]">
                            {t("matikan kalau barangnya sudah terpakai, tumpah, atau dibuang", "turn off if already consumed, spilled, or discarded")}
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          checked={restock}
                          onChange={(e) => setRestock(e.target.checked)}
                          className="h-5 w-5"
                        />
                      </label>
                    )}
                    <label className="block">
                      <span className="ink-soft text-[13px] font-medium">{t("Alasan", "Reason")}</span>
                      <input
                        value={note}
                        onChange={(e) => setNote(e.target.value.slice(0, 200))}
                        className="field mt-1 w-full text-sm"
                        placeholder={t("cth. salah pencet menu", "e.g. wrong item tapped")} aria-required="true"
                      />
                    </label>
                    <label className="block">
                      <span className="ink-soft text-[13px] font-medium">{t("PIN pemilik / manajer", "Owner / manager PIN")}</span>
                      <input
                        type="password"
                        inputMode="numeric"
                        value={pin}
                        onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                        className="field mt-1 w-full text-sm tabular-nums"
                        placeholder="••••" aria-required="true"
                      />
                    </label>
                    <button
                      onClick={submit}
                      disabled={busy || pin.length < 4 || !note.trim()}
                      className="btn-accent w-full py-3.5 text-lg"
                    >
                      {busy
                        ? t("Memproses…", "Processing…")
                        : mode === "void"
                          ? `${t("Batalkan", "Void")} ${orderLabel(open, lang)}`
                          : `${t("Kembalikan", "Refund")} ${formatRupiah(open.total)}`}
                    </button>
                    <FormHint
                      missing={missingText(
                        t("Isi", "Enter"),
                        [!note.trim() && t("alasan", "reason"), pin.length < 4 && t("PIN pemilik atau manajer", "owner or manager PIN")],
                        lang
                      )}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          /* 1 — find it */
          <div className="mt-4">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="field w-full py-3 text-sm"
              placeholder={t("Cari nomor pesanan (042) atau nomor struk", "Search order number (042) or receipt number")}
            />
            {rows === null ? (
              <p className="surface-inset rounded-2xl mt-4 px-4 py-6 text-center text-sm">{t("Memuat…", "Loading…")}</p>
            ) : rows.length === 0 ? (
              <p className="surface-inset rounded-2xl mt-4 px-4 py-6 text-center text-sm">
                {query
                  ? t("Nomor struk itu tidak ada hari ini.", "No matching receipt found today.")
                  : t("Belum ada transaksi hari ini.", "No transactions today yet.")}
              </p>
            ) : (
              <ul className="mt-4 space-y-2">
                {rows.map((row) => (
                  <li key={row.id}>
                    <button
                      onClick={() => openOrder(row)}
                      className="surface-inset rounded-2xl flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
                    >
                      <div className="min-w-0">
                        <p className="font-bold tracking-tight">
                          {row.order_no ? `${t("Pesanan", "Order")} ${row.order_no}` : `#${row.number}`}
                          {row.order_no && <span className="ink-faint font-normal"> · #{row.number}</span>}
                          {row.status !== "completed" && (
                            <span className="ink-faint font-normal">
                              {" "}
                              · {row.status === "voided" ? t("dibatalkan", "voided") : t("dikembalikan", "refunded")}
                            </span>
                          )}
                        </p>
                        <p className="ink-soft text-xs">
                          {time(row.sold_at)} · {row.line_count} {isEn ? (row.line_count === 1 ? "item" : "items") : "item"}
                          {row.staff_name ? ` · ${row.staff_name}` : ""}
                        </p>
                      </div>
                      <p className="shrink-0 font-semibold tabular-nums">{formatRupiah(row.total)}</p>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {printing && <ReceiptSheet receipt={printing} onClose={() => setPrinting(null)} />}
      {asking && (
        <ReceiptChoiceSheet
          orderId={asking.order_id}
          token={token}
          title={orderLabel(asking, lang)}
          amount={asking.total}
          change={0}
          whatsappLive={whatsappLive}
          onDone={(message) => {
            setAsking(null);
            setNotice(message);
          }}
        />
      )}
    </div>
  );
}



export function ReceiptSheet({ receipt, onClose }: { receipt: Receipt; onClose: () => void }) {
  const { lang, isEn, t } = useLang();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const when = new Date(receipt.sold_at).toLocaleString(isEn ? "en-GB" : "id-ID", {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const contact = [receipt.business_phone, receipt.business_instagram ? `IG ${receipt.business_instagram}` : null].filter(Boolean).join(" · ");
  const head = orderHeading(receipt, lang);
  const rounding = Number(receipt.rounding);
  const hasExtras =
    Number(receipt.discount_total) > 0 ||
    Number(receipt.promo_total) > 0 ||
    Number(receipt.voucher_total) > 0 ||
    Number(receipt.service_charge) > 0 ||
    Number(receipt.delivery_fee) > 0 ||
    Number(receipt.tax_total) > 0 ||
    rounding !== 0;

  return (
    <div className="sheet-scrim z-[60] items-center p-4 print:bg-transparent print:p-0 print:backdrop-blur-none" onClick={onClose}>
      <style>{`@media print { body * { visibility: hidden; } #receipt, #receipt * { visibility: visible; } #receipt { position: absolute; left: 0; top: 0; width: 80mm; max-width: none; box-shadow: none; border-radius: 0; margin: 0; } .receipt-print-panel, .receipt-print-tray { max-height: none !important; overflow: visible !important; } }`}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="receipt-sheet-title"
        onClick={(e) => e.stopPropagation()}
        className="receipt-print-panel sheet-panel w-full sm:max-w-md print:shadow-none"
      >
        <div className="px-5 pb-3.5 pt-4 print:hidden">
          <p id="receipt-sheet-title" className="flex items-center gap-2 text-[17px] font-semibold tracking-[-0.015em]">
            <IconPrinter className="h-5 w-5 shrink-0" />
            <span>{t("Struk pelanggan", "Customer receipt")}</span>
          </p>
          <p className="ink-soft mt-0.5 text-[13px]">
            {orderLabel(receipt, lang)} · {t("pratinjau kertas 80 mm.", "80 mm paper preview.")}
          </p>
        </div>

        <div className="receipt-print-tray hairline-t hairline-b min-h-0 flex-1 overflow-y-auto bg-[color:var(--surface-inset)] px-4 py-5 print:border-0 print:bg-white print:p-0">
          <div
            id="receipt"
            className="mx-auto w-[302px] max-w-full bg-white px-4 py-5 font-mono text-[12px] leading-[1.45] text-black shadow-[0_6px_22px_-8px_rgba(36,36,38,0.22)]"
          >
            {/* till-12: laid out like the paper — logo, details, number between double rules */}
            {receipt.business_logo ? (
              <Wordmark className="mx-auto w-[68%]" title={receipt.business_name} />
            ) : (
              <p className="text-center text-sm font-bold uppercase tracking-wide">{receipt.business_name}</p>
            )}
            {receipt.business_address && <p className="mt-1 text-balance text-center">{receipt.business_address}</p>}
            {contact && <p className="text-center">{contact}</p>}
            <hr className="my-2 h-[5px] border-x-0 border-y border-solid border-black" />
            <p className="text-center text-2xl font-bold leading-tight">{head.main}</p>
            {head.sub && <p className="text-center font-bold">{head.sub}</p>}
            <hr className="my-2 h-[5px] border-x-0 border-y border-solid border-black" />
            <Kv label={t("Tanggal", "Date")} value={when} />
            <Kv label={t("Jenis", "Type")} value={orderTypeLabel(receipt.order_type as OrderType, lang)} />
            {receipt.staff_name && <Kv label={t("Kasir", "Cashier")} value={receipt.staff_name} />}
            {receipt.customer_name && <Kv label={t("Pelanggan", "Customer")} value={receipt.customer_name} />}
            {receipt.delivery_address && <p className="mt-0.5 text-balance">{receipt.delivery_address}</p>}
            {receipt.status !== "completed" && (
              <p className="mt-1 text-center font-bold tracking-wider">
                {receipt.status === "voided" ? t("DIBATALKAN", "VOIDED") : t("DIKEMBALIKAN", "REFUNDED")}
              </p>
            )}
            <hr className="my-2 border-dashed border-black" />
            {receipt.lines.map((l, i) => (
              <div key={i} className="mb-1.5">
                <p className="font-bold leading-snug">
                  {l.name}
                  {l.size ? ` (${l.size})` : ""}
                </p>
                <div className="flex items-baseline justify-between gap-3 pl-3 tabular-nums">
                  <span className="min-w-0">
                    {formatQty(l.quantity, lang)} x @{formatRupiah(l.unit_price, lang).replace(/Rp\s*/g, "").trim()}
                  </span>
                  <span className="shrink-0 whitespace-nowrap text-right">
                    {formatRupiah(l.line_total, lang).replace(/Rp\s*/g, "").trim()}
                  </span>
                </div>
                {l.modifiers.map((m, j) => (
                  <div key={j} className="pl-3 text-[11px] leading-snug">
                    + {m.name}
                    {Number(m.price_delta) > 0 ? ` +${formatRupiah(m.price_delta, lang)}` : ""}
                  </div>
                ))}
                {l.notes && <div className="pl-3 text-[11px] leading-snug">* {l.notes}</div>}
              </div>
            ))}
            <hr className="my-2 border-dashed border-black" />
            <Kv
              label={t("Total item", "Total items")}
              value={formatQty(receipt.lines.reduce((n, l) => n + Math.max(0, Number(l.quantity)), 0), lang)}
            />
            {hasExtras && (
              <div className="mt-0.5 space-y-0.5">
                <SlipRow label="Subtotal" value={formatRupiah(receipt.subtotal, lang)} />
                {Number(receipt.discount_total) > 0 && (
                  <SlipRow label={t("Diskon", "Discount")} value={`-${formatRupiah(receipt.discount_total, lang)}`} />
                )}
                {Number(receipt.promo_total) > 0 && (
                  <SlipRow
                    label="Promo"
                    sub={receipt.promo_names.length ? receipt.promo_names.join(", ") : undefined}
                    value={`-${formatRupiah(receipt.promo_total, lang)}`}
                  />
                )}
                {Number(receipt.voucher_total) > 0 && (
                  <SlipRow
                    label="Voucher"
                    sub={receipt.voucher_code ?? undefined}
                    value={`-${formatRupiah(receipt.voucher_total, lang)}`}
                  />
                )}
                {Number(receipt.service_charge) > 0 && (
                  <SlipRow label="Service" value={formatRupiah(receipt.service_charge, lang)} />
                )}
                {Number(receipt.delivery_fee) > 0 && (
                  <SlipRow label={t("Ongkos kirim", "Delivery fee")} value={formatRupiah(receipt.delivery_fee, lang)} />
                )}
                {Number(receipt.tax_total) > 0 && (
                  <SlipRow
                    label={taxLineLabel(receipt.tax_label, receipt.tax_rate, receipt.tax_inclusive, lang)}
                    value={formatRupiah(receipt.tax_total, lang)}
                  />
                )}
                {rounding !== 0 && (
                  <SlipRow
                    label={t("Pembulatan", "Rounding")}
                    value={`${rounding > 0 ? "+" : "-"}${formatRupiah(Math.abs(rounding), lang)}`}
                  />
                )}
              </div>
            )}
            <hr className="my-2 h-[5px] border-x-0 border-y border-solid border-black" />
            <div className="flex items-baseline justify-between gap-3 text-[15px] font-bold tabular-nums">
              <span>TOTAL</span>
              <span className="shrink-0 whitespace-nowrap text-right">{formatRupiah(receipt.total, lang)}</span>
            </div>
            <hr className="my-2 h-[5px] border-x-0 border-y border-solid border-black" />
            {receipt.payments
              .filter((p) => Number(p.amount) > 0)
              .map((p, i) => (
                <div key={i} className="space-y-0.5">
                  <SlipRow label={paymentLabel(p, lang)} value={formatRupiah(p.amount, lang)} />
                  {p.method === "cash" && p.tendered && Number(p.tendered) > Number(p.amount) && (
                    <>
                      <SlipRow label={t("Diterima", "Tendered")} value={formatRupiah(p.tendered, lang)} />
                      <SlipRow
                        label={t("Kembali", "Change")}
                        value={formatRupiah(Number(p.tendered) - Number(p.amount), lang)}
                      />
                    </>
                  )}
                </div>
              ))}
            {(receipt.points_earned > 0 || receipt.points_redeemed > 0) && (
              <p className="mt-2 text-center text-[11px] tabular-nums">
                {receipt.points_redeemed > 0 ? `${t("Poin dipakai", "Points redeemed")}: ${receipt.points_redeemed}` : ""}
                {receipt.points_redeemed > 0 && receipt.points_earned > 0 ? " · " : ""}
                {receipt.points_earned > 0 ? `${t("Poin didapat", "Points earned")}: +${receipt.points_earned}` : ""}
              </p>
            )}
            <hr className="my-3 border-dashed border-black" />
            {receipt.order_type !== "dine_in" && (
              <p className="text-balance text-center">
                {t("Sebutkan nomor pesanan saat mengambil.", "Give your order number at pickup.")}
              </p>
            )}
            {receipt.receipt_footer && <p className="mt-0.5 text-balance text-center">{receipt.receipt_footer}</p>}
            <p className="mt-1 text-center font-bold">{t("Terima kasih!", "Thank you!")}</p>
            <p className="text-center text-[11px] tabular-nums">
              Ref {receipt.number}
              {receipt.service_date ? ` · ${serviceDateLabel(receipt.service_date, lang)}` : ""}
            </p>
          </div>
        </div>

        <div className="flex gap-2 px-5 pb-4 pt-3.5 print:hidden">
          <button type="button" onClick={onClose} className="btn-quiet flex-1 py-2.5 text-sm">
            {t("Tutup", "Close")}
          </button>
          <button type="button" onClick={() => window.print()} className="btn-accent flex-1 py-2.5 text-sm">
            {t("Cetak", "Print")}
          </button>
        </div>
      </div>
    </div>
  );
}

function SlipRow({ label, sub, value }: { label: string; sub?: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="min-w-0 leading-snug">
        {label}
        {sub && <span className="block text-[10.5px] leading-snug text-neutral-600">{sub}</span>}
      </span>
      <span className="shrink-0 whitespace-nowrap text-right tabular-nums">{value}</span>
    </div>
  );
}

function Kv({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="shrink-0">{label}</span>
      <span className="min-w-0 text-right tabular-nums">{value}</span>
    </div>
  );
}
