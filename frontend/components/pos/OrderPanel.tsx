"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconCheck, IconClose, IconLock, IconNote, IconTag } from "@/components/icons";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { serviceHint, serviceLabel, taxLineLabel } from "@/lib/pos";
import { Figure, Hint, Stepper } from "@/components/pos/parts";

export type PanelLine = {
  uid: string;
  title: string;          // "Americano · Large"
  modifiers: string[];
  notes: string;
  qty: number;
  unitPrice: number;
  discount: number;
  maxQty: number;
  guest: string | null;   // bill-2: "QR · Andi" when a guest added it from the menu
  hasOptions: boolean;    // sizes or extras: "Ubah" reopens them, note included
};

/** A line of an open bill that already went to the Bar/Dapur (bill-1): shown,
 *  locked, and only taken off with a reason. */
export type SentPanelLine = {
  uid: string;
  title: string;
  modifiers: string[];
  notes: string;
  qty: number;
  lineTotal: number;
  batch: number;
};

export type PanelQuote = {
  subtotal: string;
  discount_total: string;
  promo_total: string;
  service_charge: string;
  delivery_fee: string;
  tax_total: string;
  tax_inclusive: boolean;
  tax_label?: string;
  tax_rate?: string;
  rounding: string;
  total: string;
} | null;

/** What the panel is building (svc-6, bill-1): a fresh order, or an unpaid
 *  order reopened from "Pesanan aktif" — for dine-in, the table's open bill. */
export type PanelContext =
  | { kind: "new" }
  | { kind: "open"; title: string; source: "pos" | "menu"; dirty: boolean };

/** The order being built, always in view on a wide till and in the drawer on a
 *  narrow one. A dine-in table's bill is *sent* to the Bar/Dapur as it grows and
 *  paid once at the end; everything else is paid at the counter. */
export function OrderPanel({
  context,
  lines,
  sentLines,
  quote,
  quoting,
  orderType,
  orderTypes,
  onOrderType,
  guestName,
  onGuestName,
  tableLabel,
  onTableLabel,
  externalRef,
  onExternalRef,
  onQty,
  onEdit,
  onNote,
  onDiscount,
  onCancelSent,
  onClear,
  onHold,
  onSend,
  onPay,
  onClose,
  notice,
  error,
  busy,
}: {
  context: PanelContext;
  lines: PanelLine[];
  sentLines: SentPanelLine[];
  quote: PanelQuote;
  quoting: boolean;
  orderType: string;
  orderTypes: string[];
  onOrderType: ((t: string) => void) | null;
  guestName: string;
  onGuestName: (v: string) => void;
  tableLabel: string;
  onTableLabel: (v: string) => void;
  externalRef: string;
  onExternalRef: (v: string) => void;
  onQty: (uid: string, delta: number) => void;
  onEdit: (uid: string) => void;
  onNote: (uid: string) => void;
  onDiscount: ((uid: string) => void) | null;
  onCancelSent: (uid: string) => void;
  onClear: () => void;
  onHold: (() => void) | null;
  onSend: (() => void) | null;
  onPay: () => void;
  onClose?: () => void;
  /** What just happened (order sent, receipt queued), shown above the total. */
  notice?: ReactNode;
  error: string | null;
  busy: boolean;
}) {
  const { lang, isEn, t } = useLang();
  // Owner rule: required fields & order type turn red ONLY after a blocked
  // tap on Pay / Send / Hold, never on an untouched empty ticket.
  const [attempted, setAttempted] = useState(false);
  const tableRef = useRef<HTMLInputElement>(null);
  const ojolRef = useRef<HTMLInputElement>(null);

  const unsentCount = lines.reduce((n, l) => n + l.qty, 0);
  const sentCount = sentLines.reduce((n, l) => n + l.qty, 0);
  const gross = lines.reduce((s, l) => s + l.unitPrice * l.qty - l.discount, 0) + sentLines.reduce((s, l) => s + l.lineTotal, 0);
  const total = quote ? Number(quote.total) : gross;
  const empty = lines.length === 0 && sentLines.length === 0;
  const bill = orderType === "dine_in";
  const sendFirst = onSend !== null && lines.length > 0;
  const sendMissing = sendFirst && !tableLabel.trim() ? t("Isi nomor meja dulu", "Enter table number first") : null;
  const noType = orderType === "";
  const ojol = orderType === "pickup";
  const payMissing = empty
    ? t("Ketuk menu untuk menambahkan item", "Tap menu items to add")
    : noType
      ? t("Pilih jenis pesanan", "Choose order type")
      : ojol && !externalRef.trim()
        ? t("Isi kode pesanan ojol", "Enter delivery app code")
        : null;

  useEffect(() => {
    if (empty || (!payMissing && !sendMissing)) setAttempted(false);
  }, [empty, payMissing, sendMissing]);

  useEffect(() => {
    setAttempted(false);
  }, [orderType]);

  const showTypeError = attempted && !empty && noType;
  const showTableError = attempted && bill && !tableLabel.trim();
  const showOjolError = attempted && ojol && !externalRef.trim();

  function handlePayClick() {
    if (busy) return;
    if (payMissing) {
      if (!empty) setAttempted(true);
      if (ojol && !externalRef.trim()) ojolRef.current?.focus();
      return;
    }
    onPay();
  }

  function handleSendClick() {
    if (busy || !onSend) return;
    if (sendMissing) {
      setAttempted(true);
      tableRef.current?.focus();
      return;
    }
    onSend();
  }

  function handleHoldClick() {
    if (busy || !onHold) return;
    if (noType) {
      setAttempted(true);
      return;
    }
    onHold();
  }

  // Aligned ledger lines (Toast Now check anatomy); hide Subtotal when equal to Total.
  const parts: { label: string; value: string; saving?: boolean }[] = quote
    ? ([
        Number(quote.subtotal) !== Number(quote.total) ? { label: "Subtotal", value: formatRupiah(quote.subtotal) } : null,
        Number(quote.discount_total) > 0 ? { label: t("Diskon", "Discount"), value: `−${formatRupiah(quote.discount_total)}`, saving: true } : null,
        Number(quote.promo_total) > 0 ? { label: "Promo", value: `−${formatRupiah(quote.promo_total)}`, saving: true } : null,
        Number(quote.service_charge) > 0 ? { label: "Service", value: formatRupiah(quote.service_charge) } : null,
        Number(quote.delivery_fee) > 0 ? { label: t("Ongkos kirim", "Delivery fee"), value: formatRupiah(quote.delivery_fee) } : null,
        Number(quote.tax_total) > 0 ? { label: taxLineLabel(quote.tax_label, quote.tax_rate, quote.tax_inclusive, lang), value: formatRupiah(quote.tax_total) } : null,
        Number(quote.rounding) !== 0 ? { label: t("Pembulatan", "Rounding"), value: formatRupiah(quote.rounding) } : null,
      ].filter(Boolean) as { label: string; value: string; saving?: boolean }[])
    : [];

  const title = context.kind === "new" ? t("Pesanan baru", "New order") : context.title;
  const totalQty = unsentCount + sentCount;
  const subtitle =
    context.kind === "new"
      ? null
      : [
          bill
            ? t("Tagihan meja", "Table bill")
            : context.source === "menu"
              ? t("Dari QR", "From QR")
              : t("Disimpan di kasir", "Held at POS"),
          t("belum dibayar", "unpaid"),
          sentCount ? t(`${sentCount} terkirim`, `${sentCount} sent`) : null,
          context.dirty ? t("ada perubahan", "unsaved changes") : null,
        ]
          .filter(Boolean)
          .join(" · ");

  const line = "border-b border-[color:var(--border)]";

  return (
    <section aria-label={t("Ringkasan pesanan", "Order summary")} className="flex h-full min-h-0 flex-col">
      <header className="till-pad flex-none pt-3.5 min-[1200px]:pt-4">
        <div className="flex min-h-[2.75rem] items-center gap-2">
          <div className="flex min-w-0 flex-1 items-baseline gap-3">
            <h2 className="truncate text-[24px] font-bold leading-tight tracking-[-0.025em] min-[1200px]:text-[26px]">{title}</h2>
            {context.kind === "new" && totalQty > 0 && (
              <span className="ink-soft shrink-0 text-[15px] font-medium tabular-nums">
                {isEn ? `${totalQty} ${totalQty === 1 ? "item" : "items"}` : `${totalQty} item`}
              </span>
            )}
          </div>
          {!(empty && context.kind === "new") && (
            <button type="button" onClick={onClear} disabled={busy} className="till-text -mr-3">
              {context.kind === "new" ? t("Kosongkan", "Clear") : t("Tutup", "Close")}
            </button>
          )}
          {onClose && (
            <button type="button" onClick={onClose} aria-label={t("Tutup ringkasan", "Close summary")} className="till-round -mr-1 ml-1">
              <IconClose className="h-5 w-5" />
            </button>
          )}
        </div>
        {subtitle && <p className="ink-soft truncate text-[14px] font-medium">{subtitle}</p>}
      </header>

      <div className={`till-pad flex-none ${context.kind === "new" ? "mt-1" : "mt-3"}`}>
        {onOrderType && (
          <fieldset>
            <legend className="mb-2 flex items-baseline gap-3 text-[14px] font-semibold">
              {t("Jenis pesanan", "Order type")}
              {noType ? (
                <span className="font-semibold text-[color:var(--bad)]">{showTypeError ? t("pilih dulu", "choose one first") : t("wajib dipilih", "required")}</span>
              ) : (
                serviceHint(orderType, lang) && <span className="ink-soft font-medium">{serviceHint(orderType, lang)}</span>
              )}
            </legend>
            <div className="flex gap-2">
              {orderTypes.map((ot) => (
                <button
                  key={ot}
                  type="button"
                  onClick={() => onOrderType(ot)}
                  aria-pressed={orderType === ot}
                  data-invalid={showTypeError || undefined}
                  title={serviceHint(ot, lang)}
                  className="till-btn min-w-0 flex-auto !px-2 !text-[14px] min-[1200px]:!text-[15px]"
                >
                  {orderType === ot && <IconCheck className="hidden h-[18px] w-[18px] shrink-0 min-[1200px]:block" />}
                  {serviceLabel(ot, lang)}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        <div className={`flex gap-2.5 ${onOrderType ? "mt-2" : ""}`}>
          {bill && (
            <label className="relative w-[7.375rem] shrink-0">
              <span className={`pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[16px] font-semibold ${showTableError ? "text-[color:var(--bad)]" : ""}`}>
                {t("Meja", "Table")}
              </span>
              <input
                ref={tableRef}
                value={tableLabel}
                onChange={(e) => onTableLabel(e.target.value.slice(0, 20))}
                className="till-field !pl-[3.75rem] !pr-2 !font-semibold"
                aria-label={t("Nomor meja", "Table number")}
                aria-required="true"
                aria-invalid={showTableError || undefined}
              />
            </label>
          )}
          {ojol && (
            <input
              ref={ojolRef}
              value={externalRef}
              onChange={(e) => onExternalRef(e.target.value.slice(0, 40))}
              className="till-field !w-[11.5rem] shrink-0 !font-semibold"
              placeholder={t("Kode pesanan ojol", "App order code")}
              aria-label={t("Kode pesanan ojol", "Delivery app order code")}
              aria-required="true"
              aria-invalid={showOjolError || undefined}
              title={t("Nomor pesanan dari aplikasi GoFood / GrabFood / ShopeeFood", "Order number from GoFood / GrabFood / ShopeeFood")}
            />
          )}
          <input
            value={guestName}
            onChange={(e) => onGuestName(e.target.value.slice(0, 60))}
            className="till-field min-w-0 flex-1"
            placeholder={ojol ? t("Nama (opsional)", "Name (optional)") : t("Nama pelanggan (opsional)", "Customer name (optional)")}
            aria-label={t("Nama pelanggan", "Customer name")}
          />
        </div>
      </div>

      <div className="till-pad mt-3 flex-none">
        <div className="till-line" />
      </div>

      <div className="till-scroll till-pad flex-1">
        {empty ? (
          <div className="flex h-full min-h-[7rem] flex-col items-center justify-center pb-6 text-center">
            <p className="text-[20px] font-bold tracking-[-0.015em]">{t("Belum ada item", "No items yet")}</p>
            <p className="ink-soft mt-2 max-w-[20rem] text-[16px] font-medium leading-relaxed">
              {t("Ketuk menu untuk menambahkan. Ukuran dan pilihan wajib ditanyakan dulu.", "Tap menu items to add them. Required sizes and options are asked first.")}
            </p>
          </div>
        ) : (
          <>
            {sentLines.length > 0 && (
              <>
                <p className={`pb-2 pt-3 text-[15px] font-semibold text-[color:var(--good)] ${line}`}>{t("Sudah dikirim", "Sent")}</p>
                <ul>
                  {sentLines.map((l) => (
                    <li key={l.uid} className={`flex items-start gap-3 py-3 ${line}`}>
                      <span className="w-7 shrink-0 text-[17px] font-semibold tabular-nums">{l.qty}×</span>
                      <div className="min-w-0 flex-1">
                        <p className="text-[17px] font-semibold leading-snug">{l.title}</p>
                        {(l.modifiers.length > 0 || l.notes) && (
                          <p className="ink-soft text-[14px] font-medium leading-snug">
                            {l.modifiers.join(", ")}
                            {l.notes && <span className="font-semibold text-[color:var(--warn)]">{l.modifiers.length > 0 ? " · " : ""}“{l.notes}”</span>}
                          </p>
                        )}
                        <p className="ink-soft mt-1 flex items-center gap-1.5 text-[14px] font-medium">
                          <IconLock className="h-3.5 w-3.5 shrink-0" /> {l.batch > 1 ? t(`Tambahan ${l.batch - 1}`, `Add-on ${l.batch - 1}`) : t("Kiriman pertama", "First batch")}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        <p className="text-[17px] font-semibold tabular-nums">{formatRupiah(l.lineTotal)}</p>
                        <button type="button" onClick={() => onCancelSent(l.uid)} disabled={busy} className="till-btn !min-h-[2.75rem] !px-4 !text-[14px]">
                          {t("Batalkan", "Void")}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {lines.length > 0 && (
              <>
                {sentLines.length > 0 && (
                  <p className={`pb-2 pt-4 text-[15px] font-semibold text-[color:var(--warn)] ${line}`}>{t("Belum dikirim", "Not sent yet")}</p>
                )}
                <ul>
                  {lines.map((l) => (
                    <li key={l.uid} className={`till-line-new py-3 ${line}`}>
                      <div className="flex items-start gap-3">
                        <button
                          type="button"
                          onClick={() => onEdit(l.uid)}
                          className="flex min-h-11 min-w-0 flex-1 flex-col items-start rounded-lg text-left"
                          aria-label={t(`Ubah ${l.title}`, `Edit ${l.title}`)}
                        >
                          <span className="text-[17px] font-semibold leading-snug">
                            {l.title}
                            {l.guest && <>{" "}<span className="pill-warn align-middle">{l.guest}</span></>}
                          </span>
                          <span className="ink-soft flex flex-wrap gap-x-3 text-[14px] font-medium leading-snug">
                            {l.qty > 1 && (
                              <span className="tabular-nums">
                                {l.qty} × {formatRupiah(l.unitPrice)}
                              </span>
                            )}
                            {l.modifiers.length > 0 && <span>{l.modifiers.join(", ")}</span>}
                            {l.notes && <span className="font-semibold text-[color:var(--warn)]">“{l.notes}”</span>}
                            {l.qty >= l.maxQty && (
                              <span className="font-semibold text-[color:var(--warn)]" title={t("Stok tidak cukup untuk menambah lagi", "Not enough stock to add more")}>
                                {t("Stok tidak cukup", "No more stock")}
                              </span>
                            )}
                          </span>
                        </button>
                        <p className="shrink-0 text-right text-[17px] font-semibold leading-snug tabular-nums">
                          {formatRupiah(l.unitPrice * l.qty - l.discount)}
                          {l.discount > 0 && <span className="ink-soft block text-[14px] font-medium line-through">{formatRupiah(l.unitPrice * l.qty)}</span>}
                          {bill && sentLines.length === 0 && (
                            <span className="block text-[14px] font-semibold text-[color:var(--warn)]">{t("Belum dikirim", "Not sent")}</span>
                          )}
                        </p>
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => (l.hasOptions ? onEdit(l.uid) : onNote(l.uid))}
                          className="till-btn min-w-0 flex-1 !px-2.5 !text-[14px] min-[1200px]:!text-[15px]"
                          aria-label={
                            l.hasOptions
                              ? t(`Ubah pilihan dan catatan ${l.title}`, `Change options and note for ${l.title}`)
                              : l.notes
                                ? t(`Ubah catatan ${l.title}: ${l.notes}`, `Edit note for ${l.title}: ${l.notes}`)
                                : t(`Tambah catatan untuk ${l.title}`, `Add note for ${l.title}`)
                          }
                        >
                          <IconNote className="h-[18px] w-[18px] shrink-0" />
                          {l.hasOptions ? t("Ubah", "Change") : t("Catatan", "Note")}
                        </button>
                        {onDiscount && (
                          <button
                            type="button"
                            onClick={() => onDiscount(l.uid)}
                            className="till-btn min-w-0 flex-1 whitespace-nowrap !px-2.5 !text-[14px] tabular-nums min-[1200px]:!text-[15px]"
                            aria-label={l.discount > 0 ? t(`Ubah diskon ${l.title}`, `Edit discount for ${l.title}`) : t(`Beri diskon untuk ${l.title}`, `Add discount for ${l.title}`)}
                          >
                            <IconTag className="h-[18px] w-[18px] shrink-0" />
                            {l.discount > 0 ? `−${formatRupiah(l.discount).replace(/^Rp\s*/, "")}` : t("Diskon", "Discount")}
                          </button>
                        )}
                        <span className="ml-auto">
                          <Stepper
                            qty={l.qty}
                            min={0}
                            max={l.maxQty}
                            onChange={(d) => onQty(l.uid, d)}
                            label={t(`Jumlah ${l.title}`, `Quantity for ${l.title}`)}
                            less={l.qty === 1 ? t(`Hapus ${l.title}`, `Remove ${l.title}`) : t(`Kurangi ${l.title}`, `Decrease ${l.title}`)}
                            more={t(`Tambah ${l.title}`, `Increase ${l.title}`)}
                          />
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>

      {notice && <div className="till-pad flex-none pb-3 pt-2">{notice}</div>}

      <footer className="till-pad flex-none pb-2.5">
        <div className="till-line pt-3" />
        {!empty && quote && parts.length > 0 && (
          <dl className="mb-1.5 space-y-0.5">
            {parts.map((p) => (
              <Figure key={p.label} label={p.label} value={p.value} tone={p.saving ? "good" : undefined} />
            ))}
          </dl>
        )}
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[17px] font-bold">{bill && !empty ? t("Total tagihan", "Total bill") : "Total"}</span>
          <span className={`text-[36px] font-bold leading-[1.15] tabular-nums tracking-[-0.035em] transition-opacity min-[1200px]:text-[42px] ${quoting ? "opacity-60" : ""}`}>
            {formatRupiah(total)}
          </span>
        </div>
        {error && (
          <p role="alert" className="till-notice mt-2" data-tone="bad">
            {error}
          </p>
        )}
        <div className="mt-2.5 flex gap-2.5">
          {sendFirst ? (
            <>
              <button type="button" onClick={handlePayClick} disabled={busy} className="till-btn till-btn-lg shrink-0 !px-3.5 !text-[16px]">
                {t("Bayar sekarang", "Pay now")}
              </button>
              <button
                type="button"
                onClick={handleSendClick}
                disabled={busy}
                aria-disabled={!!sendMissing || undefined}
                data-tone="primary"
                className="till-btn till-btn-lg min-w-0 flex-1 !px-3 !text-[16px] min-[1200px]:!text-[17px]"
              >
                {t(`Kirim ke dapur/bar · ${unsentCount}`, `Send to bar/kitchen · ${unsentCount}`)}
              </button>
            </>
          ) : (
            <>
              {onHold && lines.length > 0 && !bill && (
                <button
                  type="button"
                  onClick={handleHoldClick}
                  disabled={busy}
                  aria-disabled={noType || undefined}
                  className="till-btn till-btn-lg shrink-0 !text-[16px]"
                >
                  {context.kind === "open" ? t("Simpan", "Save") : t("Simpan dulu", "Hold")}
                </button>
              )}
              <button
                type="button"
                onClick={handlePayClick}
                disabled={busy || empty}
                aria-disabled={(!empty && !!payMissing) || undefined}
                data-tone="primary"
                className="till-btn till-btn-lg min-w-0 flex-1 !px-3"
              >
                {t("Bayar", "Pay")} {formatRupiah(total)}
              </button>
            </>
          )}
        </div>
        {sendFirst ? (
          <Hint missing={sendMissing} blocked={attempted}>
            {t("Slip dan nota meja dicetak. Dibayar saat meja selesai.", "Slips and table bill print now. Pay when the table finishes.")}
          </Hint>
        ) : (
          <Hint missing={payMissing} blocked={attempted && !empty}>
            {bill && sentLines.length > 0 ? t("Ketuk menu di kiri untuk menambah", "Tap the menu on the left to add more") : null}
          </Hint>
        )}
      </footer>
    </section>
  );
}
