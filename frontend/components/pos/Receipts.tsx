"use client";

import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { orderTypeLabel, type OrderType } from "@/lib/types";
import { lineSummary, orderHeading, orderLabel, paymentLabel, serviceDateLabel, taxLineLabel, withSize } from "@/lib/pos";
import { Wordmark } from "@/components/Wordmark";
import { FormHint, missingText } from "@/components/FormHint";
import { ReceiptChoiceSheet } from "@/components/pos/ReceiptChoice";
import { IconChevronLeft, IconChevronRight, IconClose, IconPrinter, IconSearch } from "@/components/icons";
import { SlideIndicator } from "@/components/motion";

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
type StatusFilter = "all" | "completed" | "reversed";

const REV_REASONS_ID = ["Salah pencet menu", "Salah ukuran", "Tamu batal", "Minuman tumpah"];
const REV_REASONS_EN = ["Wrong item tapped", "Wrong size", "Customer cancelled", "Spilled item"];
const cleanTable = (label: string) => label.trim().replace(/^(meja|table)\s+/i, "");

export function TransactionsView({
  token,
  onReversed,
  onNewOrder,
  whatsappLive = false,
}: {
  token: string | null;
  onReversed: () => void;
  onNewOrder?: () => void;
  whatsappLive?: boolean;
}) {
  const { lang, isEn, t } = useLang();
  const [asking, setAsking] = useState<Receipt | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<(OrdersPage & { query: string }) | null>(null);
  const page = result?.query === query ? result : null;
  const rows = page?.rows ?? null;
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [open, setOpen] = useState<Receipt | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [mode, setMode] = useState<"void" | "refund" | null>(null);
  const [showReceiptInMode, setShowReceiptInMode] = useState(false);
  const [restock, setRestock] = useState(true);
  const [pin, setPin] = useState("");
  const [note, setNote] = useState("");
  const [attempted, setAttempted] = useState(false);
  const noteRef = useRef<HTMLInputElement>(null);
  const pinRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ result: ReversalResult; receipt: Receipt } | null>(null);
  const [printing, setPrinting] = useState<Receipt | null>(null);
  const [isWide, setIsWide] = useState(true);

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const sync = () => setIsWide(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    const id = setTimeout(() => {
      api<OrdersPage>(`/pos/orders?q=${encodeURIComponent(query)}&limit=100`, { token })
        .then((data) => {
          if (current) setResult({ ...data, query });
        })
        .catch((e: unknown) => {
          if (!current) return;
          setResult({ total: 0, rows: [], query });
          setError(e instanceof ApiError ? e.detail : t("Tidak bisa memuat transaksi.", "Could not load transactions."));
        });
    }, query ? 250 : 0);
    return () => {
      current = false;
      clearTimeout(id);
    };
  }, [token, t, query, revision]);

  function selectMode(next: "void" | "refund") {
    if (mode === next || busy) return;
    setMode(next);
    setShowReceiptInMode(false);
    setPin("");
    setNote("");
    setRestock(true);
    setAttempted(false);
    setError(null);
  }

  async function openOrder(row: OrderRow) {
    setError(null);
    setNotice(null);
    setDone(null);
    setLoadingDetail(true);
    try {
      setOpen(await api<Receipt>(`/pos/orders/${row.id}/receipt`, { token }));
      setMode(null);
      setShowReceiptInMode(false);
      setPin("");
      setNote("");
      setRestock(true);
      setAttempted(false);
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : t("Tidak bisa membuka struk.", "Could not open receipt."));
    } finally {
      setLoadingDetail(false);
    }
  }

  async function submit() {
    if (!open || !mode || busy) return;
    if (pin.length < 4 || !note.trim()) {
      setAttempted(true);
      if (!note.trim()) noteRef.current?.focus();
      else pinRef.current?.focus();
      return;
    }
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
      setShowReceiptInMode(false);
      setPin("");
      setAttempted(false);
      onReversed();
      setRevision((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : t("Gagal memproses — coba lagi.", "Could not process — please try again."));
    } finally {
      setBusy(false);
    }
  }

  const time = (iso: string) =>
    new Date(iso).toLocaleTimeString(isEn ? "en-GB" : "id-ID", { hour: "2-digit", minute: "2-digit", hour12: false });

  const completedRows = (rows ?? []).filter((r) => r.status === "completed");
  const reversedRows = (rows ?? []).filter((r) => r.status !== "completed");
  const completedSum = completedRows.reduce((s, r) => s + Number(r.total || 0), 0);
  const shownRows =
    statusFilter === "completed"
      ? completedRows
      : statusFilter === "reversed"
        ? reversedRows
        : rows ?? [];

  const revReasons = isEn ? REV_REASONS_EN : REV_REASONS_ID;
  const statusFilters: { id: StatusFilter; label: string; count: number }[] = [
    { id: "all", label: t("Semua", "All"), count: (rows ?? []).length },
    { id: "completed", label: t("Selesai", "Completed"), count: completedRows.length },
    { id: "reversed", label: t("Batal / refund", "Void / refund"), count: reversedRows.length },
  ];

  const positiveLines = open ? open.lines.filter((l) => Number(l.quantity) > 0) : [];
  const compactMode = mode !== null;

  const detailContent = done ? (
    <div className="flex h-full flex-col justify-between p-5">
      <div>
        <div className="rounded-2xl px-4 py-4" style={{ background: "var(--good-bg)", color: "var(--good)" }}>
          <p className="text-lg font-semibold">
            {done.result.status === "voided" ? t("Transaksi dibatalkan", "Transaction voided") : t("Uang dikembalikan", "Payment refunded")}
          </p>
          <p className="mt-1 text-sm text-[color:var(--ink)]">
            {orderLabel(done.receipt, lang)} · {formatRupiah(done.receipt.total)}
            {done.result.reversing_lines.some((l) => l.stock_after !== null)
              ? t(" · stok sudah dikembalikan", " · stock returned")
              : t(" · stok tidak dikembalikan", " · stock not returned")}
          </p>
        </div>
      </div>
      <div className="mt-4 flex gap-2.5">
        <button type="button" onClick={() => setPrinting(done.receipt)} className="btn-quiet min-h-[3rem] flex-1">
          <IconPrinter className="h-[18px] w-[18px]" /> {t("Cetak struk", "Print receipt")}
        </button>
        <button
          type="button"
          onClick={() => {
            setDone(null);
            setRevision((n) => n + 1);
          }}
          className="btn-accent min-h-[3rem] flex-1"
        >
          {t("Selesai", "Done")}
        </button>
      </div>
    </div>
  ) : loadingDetail ? (
    <div className="space-y-3 p-5" aria-busy>
      <div className="skeleton h-8 w-44" />
      <div className="skeleton h-4 w-60" />
      <div className="skeleton mt-4 h-36 w-full" />
    </div>
  ) : open ? (
    <div className="flex h-full min-h-0 flex-col">
      <header className={`hairline-b px-5 ${compactMode ? "pb-2.5 pt-3" : "pb-3 pt-3.5"}`}>
        <div className="flex items-start gap-2.5">
          <button
            type="button"
            onClick={() => setOpen(null)}
            aria-label={t("Kembali ke daftar transaksi", "Back to transactions")}
            className="icon-btn ink-soft -ml-2 -mt-0.5 h-11 w-11 shrink-0 rounded-full"
          >
            <IconChevronLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[21px] font-semibold leading-tight tracking-[-0.02em]">{orderLabel(open, lang)}</h2>
            <p className="ink-soft mt-0.5 truncate text-[12.5px] tabular-nums">
              {time(open.sold_at)} · Ref {open.number}
            </p>
          </div>
          <p className="shrink-0 text-[22px] font-semibold leading-tight tabular-nums tracking-[-0.02em]">{formatRupiah(open.total)}</p>
        </div>
        <div className={`flex flex-wrap gap-1.5 ${compactMode ? "mt-1.5" : "mt-2"}`}>
          {open.status === "completed" ? (
            <span className="pill-good">{t("Lunas", "Paid")}</span>
          ) : (
            <span className="pill-bad">{open.status === "voided" ? t("Dibatalkan", "Voided") : t("Dikembalikan", "Refunded")}</span>
          )}
          <span className="pill-quiet">{orderTypeLabel(open.order_type as OrderType, lang)}</span>
          {open.table_label && <span className="pill-quiet">{t("Meja", "Table")} {cleanTable(open.table_label)}</span>}
          {open.staff_name && <span className="pill-quiet">{open.staff_name}</span>}
          {open.customer_name && <span className="pill-quiet">{open.customer_name}</span>}
        </div>
      </header>

      <div className={`min-h-0 flex-1 overflow-y-auto px-5 ${compactMode ? "py-2.5" : "py-3"}`}>
        {error && (
          <p role="alert" className="notice notice-bad mb-3 text-sm">
            {error}
          </p>
        )}
        {/* While reversing a sale, collapse the receipt into a compact strip so
            reason, PIN, and the confirm CTA fit above the fold at 1024x768. */}
        {compactMode && !showReceiptInMode ? (
          <div className="surface-inset flex items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2">
            <div className="min-w-0">
              <p className="truncate text-[13.5px] font-semibold">
                {lineSummary(
                  positiveLines.map((l) => ({ name: l.name, size: l.size ?? null, quantity: l.quantity })),
                  2,
                  lang
                )}
              </p>
              <p className="ink-soft truncate text-[12px] tabular-nums">
                {open.payments
                  .filter((p) => Number(p.amount) > 0)
                  .map((p) => `${paymentLabel(p, lang)} ${formatRupiah(p.amount)}`)
                  .join(" + ")}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {(positiveLines.length > 2 || Number(open.subtotal) !== Number(open.total)) && (
                <button
                  type="button"
                  onClick={() => setShowReceiptInMode(true)}
                  className="btn-quiet min-h-[2.75rem] px-3 py-1.5 text-[12.5px]"
                >
                  {t("Rincian", "Items")}
                </button>
              )}
              {open.status === "completed" && (
                <button
                  type="button"
                  onClick={() => {
                    setNotice(null);
                    setAsking(open);
                  }}
                  className="btn-quiet min-h-[2.75rem] gap-1.5 px-3 py-1.5 text-[12.5px]"
                >
                  <IconPrinter className="h-4 w-4" />
                  {t("Struk", "Receipt")}
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Toast-Now check ledger */}
            <div className="surface-inset rounded-2xl px-3.5 py-2.5">
              <ul className="space-y-2 text-sm">
                {positiveLines.map((l, i) => (
                  <li key={i} className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium leading-snug">
                        <span className="font-semibold tabular-nums">{formatQty(l.quantity)}×</span> {withSize(l.name, l.size)}
                      </p>
                      {l.modifiers.length > 0 && (
                        <p className="ink-soft text-[12px]">{l.modifiers.map((m) => m.name).join(", ")}</p>
                      )}
                      {l.notes && (
                        <p className="text-[12px]" style={{ color: "var(--warn)" }}>
                          “{l.notes}”
                        </p>
                      )}
                    </div>
                    <span className="shrink-0 font-semibold tabular-nums">{formatRupiah(l.line_total)}</span>
                  </li>
                ))}
              </ul>
              <dl className="hairline-t mt-2 space-y-1 pt-2 text-[12.5px] tabular-nums">
                {Number(open.subtotal) !== Number(open.total) && (
                  <div className="flex justify-between">
                    <dt className="ink-soft">Subtotal</dt>
                    <dd className="ink-soft font-medium">{formatRupiah(open.subtotal)}</dd>
                  </div>
                )}
                {Number(open.discount_total) > 0 && (
                  <div className="flex justify-between">
                    <dt className="ink-soft">{t("Diskon", "Discount")}</dt>
                    <dd className="font-semibold text-[color:var(--good)]">−{formatRupiah(open.discount_total)}</dd>
                  </div>
                )}
                {Number(open.promo_total) > 0 && (
                  <div className="flex justify-between">
                    <dt className="ink-soft">Promo</dt>
                    <dd className="font-semibold text-[color:var(--good)]">−{formatRupiah(open.promo_total)}</dd>
                  </div>
                )}
                {Number(open.tax_total) > 0 && (
                  <div className="flex justify-between">
                    <dt className="ink-soft">{taxLineLabel(open.tax_label, open.tax_rate, open.tax_inclusive, lang)}</dt>
                    <dd className="ink-soft font-medium">{formatRupiah(open.tax_total)}</dd>
                  </div>
                )}
                {open.payments
                  .filter((p) => Number(p.amount) > 0)
                  .map((p, i) => (
                    <div key={i} className="flex justify-between">
                      <dt className="ink-soft">{paymentLabel(p, lang)}</dt>
                      <dd className="font-semibold">{formatRupiah(p.amount)}</dd>
                    </div>
                  ))}
              </dl>
              {compactMode && (
                <button
                  type="button"
                  onClick={() => setShowReceiptInMode(false)}
                  className="ink-soft mt-1.5 inline-flex min-h-[2.75rem] items-center text-[12.5px] font-semibold underline underline-offset-2"
                >
                  {t("Ringkas rincian", "Collapse items")}
                </button>
              )}
            </div>

            {open.status === "completed" && !compactMode && (
              <button
                type="button"
                onClick={() => {
                  setNotice(null);
                  setAsking(open);
                }}
                className="btn-quiet mt-2.5 min-h-[2.75rem] w-full text-sm font-semibold"
              >
                <IconPrinter className="h-4 w-4" />
                {t("Struk pelanggan — kertas atau QR", "Customer receipt — paper or QR")}
              </button>
            )}
          </>
        )}
        {notice && <p className="notice notice-good mt-2.5 text-sm">{notice}</p>}

        {open.status !== "completed" ? (
          <p className="surface-inset ink-soft mt-4 rounded-2xl px-4 py-5 text-center text-sm">
            {isEn
              ? `This transaction has already been ${open.status === "voided" ? "voided" : "refunded"} and cannot be reversed again.`
              : `Transaksi ini ${open.status === "voided" ? "sudah dibatalkan" : "sudah dikembalikan"} — tidak bisa dibalik lagi.`}
          </p>
        ) : (
          <div className={compactMode ? "mt-2.5" : "mt-3"}>
            <p className="ink-soft mb-1.5 text-[12.5px] font-semibold">
              {t("Perlu membalik transaksi? (perlu PIN pemilik/manajer)", "Need to reverse this sale? (owner/manager PIN required)")}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                aria-pressed={mode === "void"}
                onClick={() => selectMode("void")}
                disabled={busy}
                className="choice-card flex min-h-[3.25rem] flex-col items-start justify-center gap-0.5 rounded-2xl px-3 py-1.5 text-left"
              >
                <span className="text-[14.5px] font-semibold">{t("Batalkan", "Void")}</span>
                <span className="ink-soft text-[12px] font-normal leading-snug">
                  {t("Salah pencet, belum diambil", "Wrong entry, not handed out")}
                </span>
              </button>
              <button
                type="button"
                aria-pressed={mode === "refund"}
                onClick={() => selectMode("refund")}
                disabled={busy}
                className="choice-card flex min-h-[3.25rem] flex-col items-start justify-center gap-0.5 rounded-2xl px-3 py-1.5 text-left"
              >
                <span className="text-[14.5px] font-semibold">{t("Kembalikan", "Refund")}</span>
                <span className="ink-soft text-[12px] font-normal leading-snug">
                  {t("Uang kembali ke pembeli", "Money returned to buyer")}
                </span>
              </button>
            </div>

            {mode && (
              <div className="mt-2.5 space-y-2">
                {mode === "refund" && (
                  <label className="surface-inset flex min-h-[3rem] cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-sm">
                    <span>
                      <span className="font-semibold">{t("Barang kembali ke stok", "Return items to stock")}</span>
                      <span className="ink-soft mt-0.5 block text-[12px] leading-snug">
                        {t("Matikan jika terpakai, tumpah, atau dibuang", "Turn off if consumed, spilled, or discarded")}
                      </span>
                    </span>
                    <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} className="h-5 w-5" />
                  </label>
                )}
                <div>
                  <span className="ink-soft text-[12px] font-semibold">{t("Pilih alasan", "Quick reason")}</span>
                  <div className="mt-1 grid grid-cols-2 gap-1.5">
                    {revReasons.map((r) => (
                      <button
                        key={r}
                        type="button"
                        aria-pressed={note === r}
                        onClick={() => setNote(r)}
                        className="choice-chip min-h-[2.75rem] justify-center px-2.5 text-center text-[12.5px]"
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-[minmax(0,1fr)_10rem] items-end gap-2">
                  <label className="block min-w-0">
                    <span className="ink-soft block text-[12px] font-semibold">{t("Alasan", "Reason")}</span>
                    <input
                      ref={noteRef}
                      value={note}
                      onChange={(e) => setNote(e.target.value.slice(0, 200))}
                      className="field mt-1 h-11 w-full rounded-xl text-sm"
                      placeholder={t("cth. salah pencet menu", "e.g. wrong item tapped")}
                      aria-label={t("Alasan", "Reason")}
                      aria-required="true"
                      aria-invalid={(attempted && !note.trim()) || undefined}
                      data-invalid={(attempted && !note.trim()) || undefined}
                    />
                  </label>
                  <label className="block min-w-0">
                    <span className="ink-soft block truncate text-[12px] font-semibold">{t("PIN pemilik / manajer", "Owner / manager PIN")}</span>
                    <input
                      ref={pinRef}
                      type="password"
                      inputMode="numeric"
                      value={pin}
                      onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                      className="field mt-1 h-11 w-full rounded-xl text-center text-base font-semibold tabular-nums tracking-[0.28em] placeholder:text-sm placeholder:font-normal placeholder:tracking-normal"
                      placeholder={t("Masukkan PIN", "Enter PIN")}
                      aria-required="true"
                      aria-invalid={(attempted && pin.length < 4) || undefined}
                      data-invalid={(attempted && pin.length < 4) || undefined}
                    />
                  </label>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      {open.status === "completed" && mode && (
        <footer className="hairline-t px-5 pb-3 pt-2.5">
          <button
            type="button"
            onClick={submit}
            disabled={busy}
            aria-disabled={(pin.length < 4 || !note.trim()) || undefined}
            className="pos-btn-danger-solid min-h-[3.125rem] w-full"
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
            className={attempted ? "!font-semibold !text-[color:var(--bad)]" : ""}
          />
        </footer>
      )}
    </div>
  ) : (
    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
      <p className="text-[15.5px] font-semibold">{t("Pilih transaksi", "Select a transaction")}</p>
      <p className="ink-soft mt-1 max-w-[16rem] text-sm">
        {t("Lihat rincian struk, cetak ulang, atau lakukan batal/refund dengan PIN manajer.", "Inspect the receipt, reprint, or void/refund with a manager PIN.")}
      </p>
    </div>
  );

  return (
    <div className="grid min-h-0 gap-4 lg:grid-cols-[minmax(0,1fr)_420px] xl:grid-cols-[minmax(0,1fr)_450px]">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3 lg:flex-nowrap">
          <div className="min-w-0">
            <h1 className="text-[22px] font-semibold leading-tight tracking-[-0.02em]">{t("Riwayat transaksi hari ini", "Today's transactions")}</h1>
            <p className="ink-soft mt-0.5 text-[13.5px]">
              {t(
                "Buka transaksi untuk cetak ulang, batal, atau refund. Pesanan belum dibayar ada di Pesanan aktif.",
                "Open a sale to reprint, void, or refund. Unpaid orders stay in Active orders."
              )}
            </p>
          </div>
          {page && page.total > page.rows.length ? (
            <p className="ink-soft shrink-0 text-right text-[13px] font-medium">
              {t(`${page.rows.length} terbaru dari ${page.total}`, `Latest ${page.rows.length} of ${page.total}`)}
            </p>
          ) : rows && rows.length > 0 && (
            <div className="flex shrink-0 items-center gap-2 rounded-2xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3.5 py-2 text-right">
              <div>
                <p className="ink-soft whitespace-nowrap text-[12px] font-medium leading-tight">
                  {query.trim()
                    ? t(`${completedRows.length} lunas di hasil`, `${completedRows.length} paid matches`)
                    : t(`${completedRows.length} lunas hari ini`, `${completedRows.length} paid today`)}
                </p>
                <p className="whitespace-nowrap text-[16px] font-semibold leading-tight tabular-nums">{formatRupiah(completedSum)}</p>
              </div>
            </div>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2.5">
          <label className="relative block min-w-[13rem] flex-1">
            <span className="sr-only">{t("Cari transaksi", "Search transactions")}</span>
            <IconSearch className="ink-soft pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              maxLength={40}
              className={`field pos-search h-11 w-full rounded-xl pl-10 ${query ? "pr-11" : "pr-3"} text-sm`}
              placeholder={t("Pesanan (042) atau struk", "Order (042) or receipt")}
              type="search"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label={t("Hapus pencarian", "Clear search")}
                className="icon-btn absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 rounded-xl"
              >
                <IconClose className="h-4 w-4" />
              </button>
            )}
          </label>
          <div className="segmented has-slide" role="tablist" aria-label={t("Saring status", "Filter status")}>
            <SlideIndicator className="segmented-thumb" watch={`${statusFilter}-${completedRows.length}-${reversedRows.length}-${isEn}`} />
            {statusFilters.map((f) => {
              const active = statusFilter === f.id;
              return (
                <button
                  key={f.id}
                  role="tab"
                  aria-selected={active}
                  data-slide-active={active || undefined}
                  onClick={() => setStatusFilter(f.id)}
                  className="segmented-item flex min-h-[2.75rem] items-center gap-1.5 whitespace-nowrap px-3 text-[13px]"
                >
                  {f.label}
                  <span className={`tabular-nums ${active ? "font-semibold" : "ink-soft"}`}>{f.count}</span>
                </button>
              );
            })}
          </div>
        </div>

        {error && !open && (
          <p role="alert" className="notice notice-bad mt-3 text-sm">
            {error}
          </p>
        )}

        {rows === null ? (
          <ul className="mt-3.5 space-y-2" aria-busy>
            {Array.from({ length: 4 }).map((_, i) => (
              <li key={i} className="glass-card pos-pane skeleton h-[4.5rem]" />
            ))}
          </ul>
        ) : shownRows.length === 0 ? (
          <div className="glass-card pos-pane mt-3.5 px-6 py-14 text-center">
            <p className="text-[16px] font-semibold">
              {query
                ? t("Nomor struk itu tidak ada hari ini.", "No matching receipt found today.")
                : statusFilter !== "all"
                  ? t("Tidak ada transaksi di saringan ini.", "No transactions match this filter.")
                  : t("Belum ada transaksi hari ini.", "No transactions today yet.")}
            </p>
            {(query || statusFilter !== "all") && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setStatusFilter("all");
                }}
                className="btn-quiet mt-3 min-h-[2.75rem] px-4 py-2 text-sm"
              >
                {t("Tampilkan semua", "Show all")}
              </button>
            )}
          </div>
        ) : (
          <ul className="glass-card pos-pane mt-3.5 overflow-hidden p-0">
            {shownRows.map((row, i) => {
              const selected = open?.order_id === row.id;
              const isReversed = row.status !== "completed";
              return (
                <li key={row.id} className={i > 0 ? "hairline-t" : ""}>
                  <button
                    type="button"
                    aria-current={selected || undefined}
                    onClick={() => void openOrder(row)}
                    className="surface-inset pos-tx-row flex min-h-[4.75rem] w-full items-center justify-between gap-3 px-4 py-3 text-left sm:px-5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className={`text-[15.5px] font-semibold tracking-tight ${isReversed ? "ink-soft line-through" : ""}`}>
                          {row.order_no ? `${t("Pesanan", "Order")} ${row.order_no}` : `#${row.number}`}
                        </p>
                        {row.order_no && <span className="ink-soft text-[12.5px] tabular-nums">#{row.number}</span>}
                        {isReversed ? (
                          <span className="pill-bad">{row.status === "voided" ? t("Dibatalkan", "Voided") : t("Refund", "Refunded")}</span>
                        ) : row.table_label ? (
                          <span className="pill-quiet">{t("Meja", "Table")} {cleanTable(row.table_label)}</span>
                        ) : null}
                      </div>
                      <p className="ink-soft mt-0.5 text-[12.5px] tabular-nums">
                        {time(row.sold_at)} · {row.line_count} {isEn ? (row.line_count === 1 ? "item" : "items") : "item"}
                        {row.staff_name ? ` · ${row.staff_name}` : ""}
                        {row.customer_name ? ` · ${row.customer_name}` : ""}
                      </p>
                    </div>
                    <p className={`shrink-0 text-[16px] font-semibold tabular-nums ${isReversed ? "ink-soft line-through" : ""}`}>
                      {formatRupiah(row.total)}
                    </p>
                    <IconChevronRight className={`h-4 w-4 shrink-0 ${selected ? "text-[color:var(--ink)]" : "ink-soft"}`} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {isWide ? (
        <aside className="hidden lg:block">
          <div className="glass-card pos-pane sticky top-[4.25rem] flex h-[calc(100dvh-5rem)] flex-col overflow-hidden p-0 xl:top-[4.5rem] xl:h-[calc(100dvh-5.25rem)]">
            {detailContent}
          </div>
        </aside>
      ) : (open || done) ? (
        <div className="sheet-scrim lg:hidden" onClick={() => { setOpen(null); setDone(null); }}>
          <div role="dialog" aria-modal="true" aria-label={t("Rincian transaksi", "Transaction details")} className="sheet-panel h-[86dvh] sm:max-w-lg" onClick={(e) => e.stopPropagation()}>
            {detailContent}
          </div>
        </div>
      ) : null}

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
        <div className="px-5 pb-3 pt-3.5 print:hidden">
          <p id="receipt-sheet-title" className="flex items-center gap-2 text-[17px] font-semibold tracking-[-0.015em]">
            <IconPrinter className="h-5 w-5 shrink-0" />
            <span>{t("Struk pelanggan", "Customer receipt")}</span>
          </p>
          <p className="ink-soft mt-0.5 text-[13px]">
            {orderLabel(receipt, lang)} · {t("pratinjau kertas 80 mm.", "80 mm paper preview.")}
          </p>
        </div>

        <div className="receipt-print-tray hairline-t hairline-b min-h-0 flex-1 overflow-y-auto bg-[color:var(--surface-inset)] px-4 py-3.5 print:border-0 print:bg-white print:p-0">
          <div
            id="receipt"
            className="mx-auto w-[302px] max-w-full bg-white px-4 py-3.5 font-mono text-[12px] leading-[1.34] text-black shadow-[0_6px_22px_-8px_rgba(36,36,38,0.22)]"
          >
            {/* till-12: laid out like the paper — logo, details, number between double rules */}
            {receipt.business_logo ? (
              <Wordmark className="mx-auto w-[60%]" title={receipt.business_name} />
            ) : (
              <p className="text-center text-sm font-bold uppercase tracking-wide">{receipt.business_name}</p>
            )}
            {receipt.business_address && <p className="mt-1 text-center">{receipt.business_address}</p>}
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
                <div className="flex items-baseline justify-between gap-3 pl-3">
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
            <div className="flex items-baseline justify-between gap-3 text-[15px] font-bold">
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
              <p className="mt-2 text-center text-[11px]">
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
            <p className="text-center text-[11px]">
              Ref {receipt.number}
              {receipt.service_date ? ` · ${serviceDateLabel(receipt.service_date, lang)}` : ""}
            </p>
          </div>
        </div>

        <div className="flex gap-2 px-5 pb-3.5 pt-3 print:hidden">
          <button type="button" onClick={onClose} className="btn-quiet min-h-12 flex-1 py-3">
            {t("Tutup", "Close")}
          </button>
          <button type="button" onClick={() => window.print()} className="btn-accent min-h-12 flex-1 py-3">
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
      <span className="shrink-0 whitespace-nowrap text-right">{value}</span>
    </div>
  );
}

function Kv({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="shrink-0">{label}</span>
      <span className="min-w-0 text-right">{value}</span>
    </div>
  );
}
