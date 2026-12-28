"use client";

import { useEffect, useRef, useState } from "react";
import { api, sayFailure } from "@/lib/api";
import { dateTimeLabel } from "@/lib/dates";
import { formatQty, formatRupiah } from "@/lib/format";
import { useEscape } from "@/lib/hooks";
import { useLang } from "@/lib/i18n";
import { orderTypeLabel, type OrderType } from "@/lib/types";
import { clockTime, lineSummary, orderHeading, orderLabel, paymentLabel, serviceDateLabel, taxLineLabel, withSize } from "@/lib/pos";
import { Wordmark } from "@/components/Wordmark";
import { missingText } from "@/components/FormHint";
import { Figure, Hint, Sheet, tableName } from "@/components/pos/parts";
import { Arriving } from "@/components/taps";
import { itemsOn } from "@/lib/types";
import { ReceiptChoiceSheet } from "@/components/pos/ReceiptChoice";
import { IconClose, IconPrinter, IconSearch } from "@/components/icons";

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
  timezone?: string | null;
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
  item_count?: number;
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

export function TransactionsView({
  token,
  onReversed,
  whatsappLive = false,
  businessName,
  staffName,
}: {
  token: string | null;
  onReversed: () => void;
  whatsappLive?: boolean;
  businessName?: string;
  staffName?: string;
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
  const [done, setDone] = useState<{ result: ReversalResult; receipt: Receipt; keptOut: boolean } | null>(null);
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
          setError(sayFailure(e, t("Tidak bisa memuat transaksi.", "Could not load transactions.")));
        });
    }, query ? 250 : 0);
    return () => {
      current = false;
      clearTimeout(id);
    };
  }, [token, t, query, revision]);

  const drawerRef = useRef<HTMLDivElement>(null);
  function leaveDetail() {
    setOpen(null);
    setDone(null);
  }
  useEscape(!isWide && !!(open || done) && !busy, leaveDetail, drawerRef);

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
    if (busy) return;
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
      setError(sayFailure(e, t("Tidak bisa membuka struk.", "Could not open receipt.")));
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
      setDone({ result, receipt, keptOut: mode === "refund" && !restock });
      setOpen(null);
      setMode(null);
      setShowReceiptInMode(false);
      setPin("");
      setAttempted(false);
      onReversed();
      setRevision((n) => n + 1);
    } catch (e) {
      setError(sayFailure(e, t("Gagal memproses — coba lagi.", "Could not process — please try again.")));
    } finally {
      setBusy(false);
    }
  }

  const time = (iso: string) => clockTime(iso, lang);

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
  const title = (r: Receipt) => orderLabel(r, lang);

  // Asked for more than anything else here, so it waits next to the total, not
  // at the end of a long bill. While reversing a sale it goes back into the list.
  const receiptButton = open?.status === "completed" && (
    <>
      <button
        type="button"
        onClick={() => {
          setNotice(null);
          setAsking(open);
        }}
        className={`till-btn w-full ${compactMode && !showReceiptInMode ? "mt-3" : ""}`}
      >
        <IconPrinter className="h-5 w-5" />
        {t("Struk pelanggan: kertas atau QR", "Customer receipt: paper or QR")}
      </button>
      {notice && (
        <p className="till-notice mt-2.5" data-tone="good" role="status">
          {notice}
        </p>
      )}
    </>
  );

  const detailContent = done ? (
    <div className="till-pad flex h-full flex-col justify-between pb-10 pt-5">
      <div className="till-notice !px-5 !py-5" data-tone="good" role="status">
        <p className="text-[22px] font-bold tracking-[-0.02em]">
          {done.result.status === "voided" ? t("Transaksi dibatalkan", "Transaction voided") : t("Uang dikembalikan", "Payment refunded")}
        </p>
        <p className="mt-1 text-[16px] font-medium">
          {title(done.receipt)} · {formatRupiah(done.receipt.total)}
          {/* A drink made from a recipe gives its ingredients back, which this
              answer does not list, so then nothing is claimed either way. */}
          {done.keptOut
            ? t(" · stok tidak dikembalikan", " · stock not returned")
            : done.result.reversing_lines.some((l) => l.stock_after !== null)
              ? t(" · stok sudah dikembalikan", " · stock returned")
              : ""}
        </p>
      </div>
      <div className="flex gap-2.5">
        <button type="button" onClick={() => setPrinting(done.receipt)} className="till-btn till-btn-lg flex-1">
          <IconPrinter className="h-5 w-5" /> {t("Cetak struk", "Print receipt")}
        </button>
        <button
          type="button"
          onClick={() => {
            setDone(null);
            setRevision((n) => n + 1);
          }}
          className="till-btn till-btn-lg flex-1"
          data-tone="primary"
        >
          {t("Selesai", "Done")}
        </button>
      </div>
    </div>
  ) : loadingDetail ? (
    <div className="till-pad space-y-3 pt-5" aria-busy>
      <div className="till-skeleton h-8 w-44" />
      <div className="till-skeleton h-4 w-60" />
      <div className="till-skeleton mt-4 h-36 w-full" />
    </div>
  ) : open ? (
    <div className="flex h-full min-h-0 flex-col">
      <header className="till-pad flex flex-none items-start gap-3 pb-2 pt-4">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[26px] font-bold leading-tight tracking-[-0.025em]">{title(open)}</h2>
          <p className="ink-soft mt-0.5 text-[15px] font-medium leading-snug tabular-nums">
            {[time(open.sold_at), open.staff_name, open.customer_name ? `${t("untuk", "for")} ${open.customer_name}` : null, `Ref ${open.number}`].filter(Boolean).join(" · ")}
          </p>
          <div className={`mt-2.5 flex-wrap gap-1.5 ${compactMode && !showReceiptInMode ? "hidden" : "flex"}`}>
            {open.status === "completed" ? (
              <span className="till-pill" data-tone="good">{t("Lunas", "Paid")}</span>
            ) : (
              <span className="till-pill" data-tone={open.status === "voided" ? "bad" : undefined}>{open.status === "voided" ? t("Dibatalkan", "Voided") : t("Dikembalikan", "Refunded")}</span>
            )}
            <span className="till-pill">{orderTypeLabel(open.order_type as OrderType, lang)}</span>
            {open.external_ref?.trim() && (
              <span className="till-pill !whitespace-normal [overflow-wrap:anywhere]" title={t("Kode pesanan ojol", "Delivery app order code")}>
                {t("Kode", "Code")} {open.external_ref.trim()}
              </span>
            )}
            {open.table_label && (
              <span className="till-pill">
                {tableName(open.table_label, lang)}
              </span>
            )}
          </div>
        </div>
        <button type="button" onClick={() => !busy && setOpen(null)} aria-label={t("Kembali ke daftar transaksi", "Back to transactions")} className="till-round">
          <IconClose className="h-5 w-5" />
        </button>
      </header>

      <div className="till-scroll till-pad flex-1 pb-4">
        {error && (
          <p role="alert" className="till-notice mb-3" data-tone="bad">
            {error}
          </p>
        )}
        {/* While reversing a sale the receipt folds to one line, so the reason,
            the PIN and the button fit without scrolling. */}
        {compactMode && !showReceiptInMode ? (
          <div className="flex items-center justify-between gap-3 border-b border-[color:var(--border)] py-2">
            <p className="min-w-0 text-[16px] font-semibold leading-snug">
              {lineSummary(
                positiveLines.map((l) => ({ name: l.name, size: l.size ?? null, quantity: l.quantity })),
                2,
                lang
              )}
            </p>
            <button type="button" onClick={() => setShowReceiptInMode(true)} className="till-text -mr-3">
              {t("Rincian", "Items")}
            </button>
          </div>
        ) : (
          <>
            <ul>
              {positiveLines.map((l, i) => (
                <li key={i} className="flex items-start gap-3 border-b border-[color:var(--border)] py-3 text-[17px] font-semibold leading-snug">
                  <span className="w-7 shrink-0 tabular-nums">{formatQty(l.quantity)}×</span>
                  <div className="min-w-0 flex-1">
                    <p className="[overflow-wrap:anywhere]">{withSize(l.name, l.size)}</p>
                    {(l.modifiers.length > 0 || l.notes) && (
                      <p className="ink-soft text-[14px] font-medium">
                        {l.modifiers.map((m) => m.name).join(", ")}
                        {l.notes && <span className="font-semibold text-[color:var(--ink)]">{l.modifiers.length > 0 ? " · " : ""}“{l.notes}”</span>}
                      </p>
                    )}
                    {Number(l.unit_price) * Number(l.quantity) > Number(l.line_total) && (
                      <p className="ink-soft text-[14px] font-medium tabular-nums">{t("diskon", "discount")} {formatRupiah(Number(l.unit_price) * Number(l.quantity) - Number(l.line_total))}</p>
                    )}
                  </div>
                  <span className="shrink-0 tabular-nums">{formatRupiah(l.line_total)}</span>
                </li>
              ))}
            </ul>
            <dl className="space-y-0.5 py-3">
              {Number(open.subtotal) !== Number(open.total) && <Figure label="Subtotal" value={formatRupiah(open.subtotal)} />}
              {Number(open.discount_total) > 0 && <Figure label={t("Diskon", "Discount")} value={`−${formatRupiah(open.discount_total)}`} tone="good" />}
              {Number(open.promo_total) > 0 && <Figure label="Promo" value={`−${formatRupiah(open.promo_total)}`} tone="good" />}
              {Number(open.voucher_total) > 0 && <Figure label={`Voucher ${open.voucher_code ?? ""}`} value={`−${formatRupiah(open.voucher_total)}`} tone="good" />}
              {Number(open.tax_total) > 0 && <Figure label={taxLineLabel(open.tax_label, open.tax_rate, open.tax_inclusive, lang)} value={formatRupiah(open.tax_total)} />}
              {open.payments
                .filter((p) => Number(p.amount) > 0)
                .map((p, i) => (
                  <Figure key={i} label={paymentLabel(p, lang)} value={formatRupiah(p.amount)} />
                ))}
            </dl>
            {compactMode && (
              <button type="button" onClick={() => setShowReceiptInMode(false)} className="till-text -ml-3 mb-2">
                {t("Ringkas rincian", "Collapse items")}
              </button>
            )}
          </>
        )}

        {mode && receiptButton}

        {open.status !== "completed" ? (
          <p className="ink-soft mt-2 text-[16px] font-medium leading-relaxed">
            {isEn
              ? `This transaction has already been ${open.status === "voided" ? "voided" : "refunded"} and cannot be reversed again.`
              : `Transaksi ini ${open.status === "voided" ? "sudah dibatalkan" : "sudah dikembalikan"} — tidak bisa dibalik lagi.`}
          </p>
        ) : (
          <>
            <div className="mt-2.5 grid grid-cols-2 gap-2.5" role="group" aria-label={t("Perlu membalik transaksi? (perlu PIN pemilik/manajer)", "Need to reverse this sale? (owner/manager PIN required)")}>
              {(
                [
                  ["void", t("Batalkan", "Void"), t("Salah pencet, belum diambil", "Wrong entry, not handed out")],
                  ["refund", t("Kembalikan", "Refund"), t("Uang kembali ke pembeli", "Money returned to buyer")],
                ] as ["void" | "refund", string, string][]
              ).map(([id, text, sub]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={mode === id}
                  onClick={() => selectMode(id)}
                  disabled={busy}
                  className="till-btn !min-h-[4.5rem] !flex-col !items-start !justify-start !gap-0.5 !px-4 !py-3 !text-left"
                >
                  <span className={`text-[17px] ${mode === id ? "" : "text-[color:var(--bad)]"}`}>{text}</span>
                  <span className={`text-[14px] font-medium leading-snug ${mode === id ? "opacity-80" : "ink-soft"}`}>{sub}</span>
                </button>
              ))}
            </div>
            {!mode && <p className="ink-soft mt-2.5 text-[14px] font-medium">{t("Perlu PIN pemilik atau manajer.", "Needs an owner or manager PIN.")}</p>}

            {mode && (
              <div className="mt-3.5 space-y-3">
                {mode === "refund" && (
                  <label className="flex min-h-[2.75rem] cursor-pointer items-center justify-between gap-3">
                    <span>
                      <span className="block text-[16px] font-semibold">{t("Barang kembali ke stok", "Return items to stock")}</span>
                      <span className="ink-soft block text-[14px] font-medium leading-snug">
                        {t("Matikan jika terpakai, tumpah, atau dibuang", "Turn off if consumed, spilled, or discarded")}
                      </span>
                    </span>
                    <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} />
                  </label>
                )}
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block min-w-0">
                    <span className="mb-2 block text-[15px] font-semibold">{t("Alasan", "Reason")}</span>
                    <input
                      ref={noteRef}
                      value={note}
                      onChange={(e) => setNote(e.target.value.slice(0, 200))}
                      className="till-field"
                      placeholder={t("cth. salah pencet", "e.g. wrong item")}
                      aria-label={t("Alasan", "Reason")}
                      aria-required="true"
                      aria-invalid={(attempted && !note.trim()) || undefined}
                    />
                  </label>
                  <label className="block min-w-0">
                    <span className="mb-2 block truncate text-[15px] font-semibold">{t("PIN pemilik / manajer", "Owner / manager PIN")}</span>
                    <input
                      ref={pinRef}
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      value={pin}
                      onChange={(e) => setPin(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                      className="till-field !font-bold tracking-[0.28em] placeholder:!font-medium placeholder:tracking-normal"
                      placeholder={t("Masukkan PIN", "Enter PIN")}
                      aria-required="true"
                      aria-invalid={(attempted && pin.length < 4) || undefined}
                    />
                  </label>
                </div>
                <div className="!mt-2.5 grid grid-cols-2 gap-2" role="group" aria-label={t("Pilih alasan", "Quick reason")}>
                  {revReasons.map((r) => (
                    <button key={r} type="button" aria-pressed={note === r} onClick={() => setNote(r)} className="till-btn !px-2 !text-[14px]">
                      {r}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
      <footer className={`till-pad flex-none ${mode ? "pb-2.5" : "pb-6"}`}>
        <div className="till-line pt-3.5" />
        {!mode && receiptButton && <div className="mb-3">{receiptButton}</div>}
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[17px] font-bold">Total</span>
          <span className={`text-[30px] font-bold leading-[1.2] tabular-nums tracking-[-0.03em] min-[1200px]:text-[32px] ${open.status === "completed" ? "" : "ink-soft line-through decoration-2"}`}>{formatRupiah(open.total)}</span>
        </div>
        {open.status === "completed" && mode && (
          <>
            <button type="button" onClick={submit} disabled={busy} aria-disabled={pin.length < 4 || !note.trim() || undefined} className="till-btn till-btn-lg mt-2.5 w-full" data-tone="danger">
              {busy ? t("Memproses…", "Processing…") : mode === "void" ? `${t("Batalkan", "Void")} ${title(open)}` : `${t("Kembalikan", "Refund")} ${formatRupiah(open.total)}`}
            </button>
            <Hint
              missing={missingText(
                t("Isi", "Enter"),
                [!note.trim() && t("alasan", "reason"), pin.length < 4 && t("PIN pemilik atau manajer", "owner or manager PIN")],
                lang
              )}
              blocked={attempted}
            />
          </>
        )}
      </footer>
    </div>
  ) : (
    <div className="till-pad flex flex-1 flex-col items-center justify-center text-center">
      <p className="text-[20px] font-bold tracking-[-0.015em]">{t("Salah pencet setelah dibayar?", "Rang it up wrong?")}</p>
      <p className="ink-soft mt-2 max-w-[21rem] text-[16px] font-medium leading-relaxed">
        {t(
          "Buka transaksinya, lalu batalkan atau kembalikan. Perlu PIN pemilik atau manajer. Struk bisa dicetak ulang dari sini juga. Pesanan yang belum dibayar ada di Pesanan aktif.",
          "Open the sale, then void or refund it. Needs an owner or manager PIN. Receipts can be reprinted here too. Unpaid orders stay in Active orders."
        )}
      </p>
    </div>
  );

  return (
    <main className="till-body">
      <div className="till-scroll till-scroll-under till-pad pb-6">
        <div className="till-stick sticky top-0 z-10 bg-[color:var(--canvas)] pb-3 pt-4">
          <div className="flex items-end justify-between gap-3">
            <h1 className="text-[26px] font-bold leading-tight tracking-[-0.025em]">{t("Riwayat transaksi hari ini", "Today's transactions")}</h1>
            {page && page.total > page.rows.length ? (
              <p className="ink-soft shrink-0 pb-0.5 text-[15px] font-medium tabular-nums">
                {t(`${page.rows.length} terbaru dari ${page.total}`, `Latest ${page.rows.length} of ${page.total}`)}
              </p>
            ) : (
              rows &&
              rows.length > 0 && (
                <p className="ink-soft shrink-0 pb-0.5 text-right text-[15px] font-medium tabular-nums">
                  {query.trim() ? t(`${completedRows.length} lunas di hasil`, `${completedRows.length} paid matches`) : t(`${completedRows.length} lunas hari ini`, `${completedRows.length} paid today`)}
                  <span className="ml-2 font-bold text-[color:var(--ink)]">{formatRupiah(completedSum)}</span>
                </p>
              )
            )}
          </div>
          <label className="relative mt-3 block">
            <span className="sr-only">{t("Cari transaksi", "Search transactions")}</span>
            <IconSearch className="pointer-events-none absolute left-4 top-1/2 h-[22px] w-[22px] -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              maxLength={40}
              className="till-search"
              placeholder={t("Cari nomor pesanan (042) atau nomor struk", "Search order number (042) or receipt number")}
              type="search"
            />
            {query && (
              <button type="button" onClick={() => setQuery("")} aria-label={t("Hapus pencarian", "Clear search")} className="absolute right-0 top-0 flex h-full w-[3.25rem] items-center justify-center">
                <IconClose className="h-5 w-5" />
              </button>
            )}
          </label>
          <div className="mt-2.5 flex flex-wrap gap-2" role="tablist" aria-label={t("Saring status", "Filter status")}>
            {statusFilters.map((f) => (
              <button key={f.id} type="button" role="tab" aria-selected={statusFilter === f.id} onClick={() => setStatusFilter(f.id)} className="till-btn till-chip">
                {f.label}
                <span className="tabular-nums">{f.count}</span>
              </button>
            ))}
          </div>
        </div>

        {error && !open && (
          <p role="alert" className="till-notice mb-3" data-tone="bad">
            {error}
          </p>
        )}

        {rows === null ? (
          <ul className="space-y-2.5" aria-busy>
            {Array.from({ length: 5 }).map((_, i) => (
              <li key={i} className="till-skeleton h-[5.5rem] !rounded-[1.25rem]" />
            ))}
          </ul>
        ) : shownRows.length === 0 ? (
          <div className="px-6 py-20 text-center">
            <p className="text-[20px] font-bold tracking-[-0.015em]">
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
                className="till-btn mt-5"
              >
                {t("Tampilkan semua", "Show all")}
              </button>
            )}
          </div>
        ) : (
          <ul className="space-y-2.5">
            {shownRows.map((row) => {
              const isReversed = row.status !== "completed";
              return (
                <li key={row.id}>
                  <button
                    type="button"
                    aria-current={open?.order_id === row.id || undefined}
                    onClick={() => void openOrder(row)}
                    className="till-card flex min-h-[5.5rem] items-center gap-4 px-5 py-3"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2.5">
                        <span className={`text-[19px] font-bold leading-snug tracking-[-0.015em] ${isReversed ? "ink-soft" : ""}`}>
                          {row.order_no ? `${t("Pesanan", "Order")} ${row.order_no}` : `#${row.number}`}
                        </span>
                        {row.order_no && <span className="ink-soft truncate text-[14px] font-medium tabular-nums">#{row.number}</span>}
                      </span>
                      <span className="ink-soft mt-0.5 block truncate text-[15px] font-medium tabular-nums">
                        {time(row.sold_at)} · {itemsOn(row)} {isEn ? (itemsOn(row) === 1 ? "item" : "items") : "item"}
                        {row.table_label ? ` · ${tableName(row.table_label, lang)}` : ""}
                        {row.staff_name ? ` · ${row.staff_name}` : ""}
                        {row.customer_name ? ` · ${row.customer_name}` : ""}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className={`block text-[21px] font-bold leading-tight tabular-nums tracking-[-0.025em] ${isReversed ? "ink-soft line-through decoration-2" : ""}`}>{formatRupiah(row.total)}</span>
                      {isReversed && <span className={`mt-0.5 block text-[14px] font-semibold ${row.status === "voided" ? "text-[color:var(--bad)]" : "ink-soft"}`}>{row.status === "voided" ? t("Dibatalkan", "Voided") : t("Dikembalikan", "Refunded")}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {isWide ? (
        <aside className="till-side max-lg:!hidden">{detailContent}</aside>
      ) : open || done ? (
        <Arriving
          className="till-scrim lg:!hidden"
          onClick={() => !busy && leaveDetail()}
        >
          <div ref={drawerRef} role="dialog" aria-modal="true" aria-label={t("Rincian transaksi", "Transaction details")} className="till-drawer" onClick={(e) => e.stopPropagation()}>
            {detailContent}
          </div>
        </Arriving>
      ) : null}

      {printing && <ReceiptSheet receipt={printing} onClose={() => setPrinting(null)} />}
      {asking && (
        <ReceiptChoiceSheet
          orderId={asking.order_id}
          token={token}
          title={title(asking)}
          amount={asking.total}
          change={0}
          justPaid={false}
          whatsappLive={whatsappLive}
          businessName={businessName}
          staffName={staffName}
          onDone={(message) => {
            setAsking(null);
            setNotice(message);
          }}
        />
      )}
    </main>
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

  const when = dateTimeLabel(new Date(receipt.sold_at), undefined, lang);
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
    <Sheet
      z={60}
      className="receipt-print-panel slip-print-panel"
      title={t("Struk pelanggan", "Customer receipt")}
      sub={`${orderLabel(receipt, lang)} · ${t("pratinjau kertas 80 mm.", "80 mm paper preview.")}`}
      onClose={onClose}
      footer={
        <div className="flex gap-3 pb-7">
          <button type="button" onClick={onClose} className="till-btn till-btn-lg min-w-[7.5rem]">
            {t("Tutup", "Close")}
          </button>
          <button type="button" onClick={() => window.print()} className="till-btn till-btn-lg flex-1" data-tone="primary">
            {t("Cetak", "Print")}
          </button>
        </div>
      }
    >
      <style>{`@media print { body * { visibility: hidden; } #receipt, #receipt * { visibility: visible; } #receipt { position: absolute; left: 0; top: 0; width: 80mm; max-width: none; box-shadow: none; border-radius: 0; margin: 0; } .receipt-print-panel, .receipt-print-tray { max-height: none !important; overflow: visible !important; } }`}</style>
        <div className="receipt-print-tray till-scroll flex-1 bg-[color:var(--canvas)] px-4 py-5 print:bg-white print:p-0">
          <div
            id="receipt"
            className="mx-auto w-[302px] max-w-full bg-white px-4 py-3.5 font-mono text-[12px] leading-[1.34] text-black"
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
                    {/* Before the discount, like the paper: the lines add up to Subtotal, "Diskon" takes it off once. */}
                    {formatRupiah(Number(l.unit_price) * Number(l.quantity), lang).replace(/Rp\s*/g, "").trim()}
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
    </Sheet>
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
