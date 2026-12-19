"use client";

import { useEffect, useRef, useState } from "react";
import { IconClose, IconLock, IconNote, IconTag } from "@/components/icons";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { serviceHint, serviceLabel, taxLineLabel } from "@/lib/pos";
import { FormHint } from "@/components/FormHint";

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
      ? empty
        ? t("Pilih menu di sebelah kiri", "Pick items on the left")
        : null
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

  return (
    <section aria-label={t("Ringkasan pesanan", "Order summary")} className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 px-3.5 pb-2 pt-3 xl:px-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-[18px] font-semibold tracking-[-0.015em]">{title}</h2>
            {totalQty > 0 && (
              <span className="pill-quiet tabular-nums">
                {isEn ? `${totalQty} ${totalQty === 1 ? "item" : "items"}` : `${totalQty} item`}
              </span>
            )}
          </div>
          {subtitle && <p className="ink-soft truncate text-[12.5px]">{subtitle}</p>}
        </div>
        {!(empty && context.kind === "new") && (
          <button
            type="button"
            onClick={onClear}
            disabled={busy}
            className="ink-soft -mr-1 inline-flex h-11 shrink-0 items-center rounded-xl px-3 text-[13px] font-medium transition-colors hover:bg-[color:var(--row-hover)] hover:text-[color:var(--bad)] active:bg-[color:var(--row-press)]"
          >
            {context.kind === "new" ? t("Kosongkan", "Clear") : t("Tutup", "Close")}
          </button>
        )}
        {onClose && (
          <button type="button" onClick={onClose} aria-label={t("Tutup ringkasan", "Close summary")} className="icon-btn ink-soft h-11 w-11 shrink-0 rounded-full">
            <IconClose className="h-5 w-5" />
          </button>
        )}
      </header>

      <div className="px-3.5 xl:px-4">
        {onOrderType && (
          <fieldset>
            <legend className="mb-1.5 flex items-baseline gap-1.5 text-[12.5px] font-semibold">
              {t("Jenis pesanan", "Order type")}
              {noType ? (
                <span className={showTypeError ? "text-[12.5px] font-semibold text-[color:var(--bad)]" : "ink-soft text-[12.5px] font-normal"}>
                  {showTypeError ? t("· pilih dulu", "· required") : t("· wajib dipilih", "· required")}
                </span>
              ) : (
                serviceHint(orderType, lang) && <span className="ink-soft text-[12.5px] font-normal">· {serviceHint(orderType, lang)}</span>
              )}
            </legend>
            <div className="grid grid-cols-3 gap-1.5">
              {orderTypes.map((ot) => (
                <button
                  key={ot}
                  type="button"
                  onClick={() => onOrderType(ot)}
                  aria-pressed={orderType === ot}
                  data-invalid={showTypeError || undefined}
                  title={serviceHint(ot, lang)}
                  className="pos-type-btn"
                >
                  {serviceLabel(ot, lang)}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        <div className={`flex gap-2 ${onOrderType ? "mt-2" : ""}`}>
          {bill && (
            <label className="relative flex w-28 shrink-0 items-center">
              <span className={`pointer-events-none absolute left-3 text-[13px] font-medium ${showTableError ? "text-[color:var(--bad)]" : "ink-soft"}`}>
                {t("Meja", "Table")}
              </span>
              <input
                ref={tableRef}
                value={tableLabel}
                onChange={(e) => onTableLabel(e.target.value.slice(0, 20))}
                className="field min-h-[2.75rem] rounded-xl py-2 pl-14 pr-2 text-sm font-semibold"
                aria-label={t("Nomor meja", "Table number")}
                aria-required="true"
                aria-invalid={showTableError || undefined}
                data-invalid={showTableError || undefined}
              />
            </label>
          )}
          {ojol && (
            <input
              ref={ojolRef}
              value={externalRef}
              onChange={(e) => onExternalRef(e.target.value.slice(0, 40))}
              className="field min-h-[2.75rem] w-[10.5rem] rounded-xl px-3 py-2 text-sm font-semibold"
              placeholder={t("Kode pesanan ojol", "App order code")}
              aria-label={t("Kode pesanan ojol", "Delivery app order code")}
              aria-required="true"
              aria-invalid={showOjolError || undefined}
              data-invalid={showOjolError || undefined}
              title={t("Nomor pesanan dari aplikasi GoFood / GrabFood / ShopeeFood", "Order number from GoFood / GrabFood / ShopeeFood")}
            />
          )}
          <input
            value={guestName}
            onChange={(e) => onGuestName(e.target.value.slice(0, 60))}
            className="field min-h-[2.75rem] min-w-0 flex-1 rounded-xl px-3 py-2 text-sm"
            placeholder={ojol ? t("Nama (opsional)", "Name (optional)") : t("Nama pelanggan (opsional)", "Customer name (optional)")}
            aria-label={t("Nama pelanggan", "Customer name")}
          />
        </div>
      </div>

      <div className="mt-2.5 min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 xl:px-4">
        {empty ? (
          <div className="flex h-full min-h-[8rem] flex-col items-center justify-center pb-20 text-center">
            <p className="text-[15px] font-semibold">{t("Belum ada item", "No items yet")}</p>
            <p className="ink-soft mt-1 max-w-[15.5rem] text-sm leading-relaxed">
              {t(
                "Ketuk menu di sebelah kiri untuk mulai. Ukuran dan pilihan wajib ditanyakan otomatis.",
                "Tap menu items on the left to start. Required sizes and options open automatically."
              )}
            </p>
          </div>
        ) : (
          <>
            {sentLines.length > 0 && (
              <>
                <p className="ink-soft pb-1 text-[12px] font-semibold uppercase tracking-[0.05em]">{t("Sudah dikirim", "Sent")}</p>
                <ul className="hairline-t">
                  {sentLines.map((l) => (
                    <li key={l.uid} className="hairline-b flex items-start gap-2.5 py-2.5">
                      <span className="w-6 shrink-0 text-[14.5px] font-semibold tabular-nums">{l.qty}×</span>
                      <div className="min-w-0 flex-1">
                        <p className="text-[14.5px] font-medium leading-snug">{l.title}</p>
                        {l.modifiers.length > 0 && <p className="ink-soft text-[12.5px] leading-snug">{l.modifiers.join(", ")}</p>}
                        {l.notes && (
                          <p className="mt-0.5 flex items-center gap-1 text-[12.5px] leading-snug" style={{ color: "var(--warn)" }}>
                            <IconNote className="h-3.5 w-3.5 shrink-0" /> {l.notes}
                          </p>
                        )}
                        <p className="ink-soft mt-0.5 flex items-center gap-1 text-[12px]">
                          <IconLock className="h-3 w-3" /> {l.batch > 1 ? t(`Tambahan ${l.batch - 1}`, `Add-on ${l.batch - 1}`) : t("Kiriman pertama", "First batch")}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-0.5">
                        <p className="text-[14px] font-medium tabular-nums">{formatRupiah(l.lineTotal)}</p>
                        <button
                          type="button"
                          onClick={() => onCancelSent(l.uid)}
                          disabled={busy}
                          className="ink-soft -mr-1.5 inline-flex min-h-[2.75rem] items-center rounded-lg px-2.5 text-xs font-medium hover:bg-[color:var(--bad-bg)] hover:text-[color:var(--bad)]"
                        >
                          {t("batalkan", "void")}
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
                  <p className="pb-1 pt-3.5 text-[12px] font-semibold uppercase tracking-[0.05em]" style={{ color: "var(--warn)" }}>
                    {t("Belum dikirim", "Not sent yet")}
                  </p>
                )}
                <ul className="hairline-t">
                  {lines.map((l) => (
                    <li key={l.uid} className="line-in hairline-b py-2.5">
                      <div className="flex items-start gap-2.5">
                        <button
                          type="button"
                          onClick={() => onEdit(l.uid)}
                          className="flex min-h-11 min-w-0 flex-1 flex-col items-start rounded-lg text-left"
                          aria-label={t(`Ubah ${l.title}`, `Edit ${l.title}`)}
                        >
                          <p className="text-[15px] font-semibold leading-snug">
                            {l.title}
                            {l.guest && <span className="pill-warn ml-1.5 align-middle">{l.guest}</span>}
                          </p>
                          {l.modifiers.length > 0 && <p className="ink-soft text-[12.5px] leading-snug">{l.modifiers.join(", ")}</p>}
                          {l.notes && (
                            <p className="mt-0.5 text-[12.5px] font-medium leading-snug" style={{ color: "var(--warn)" }}>
                              “{l.notes}”
                            </p>
                          )}
                          {l.qty > 1 && (
                            <p className="ink-soft mt-0.5 text-[12px] tabular-nums">
                              {l.qty} × {formatRupiah(l.unitPrice)}
                            </p>
                          )}
                          {l.qty >= l.maxQty && (
                            <p className="mt-0.5 text-xs font-medium" style={{ color: "var(--warn)" }}>
                              {t("Stok tidak cukup untuk menambah lagi", "Not enough stock to add more")}
                            </p>
                          )}
                        </button>
                        <p className="shrink-0 text-right text-[15px] font-semibold tabular-nums">
                          {formatRupiah(l.unitPrice * l.qty - l.discount)}
                          {l.discount > 0 && (
                            <span className="ink-soft block text-[12px] font-normal line-through">{formatRupiah(l.unitPrice * l.qty)}</span>
                          )}
                        </p>
                      </div>
                      {/* 44px action chips + 48px steppers sized to avoid "Ubah c..." truncation beside discounts at 1024px. */}
                      <div className="mt-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onNote(l.uid)}
                          data-set={l.notes ? "note" : undefined}
                          className="line-action h-11 shrink-0 gap-1 px-2.5 text-[12.5px] xl:gap-1.5 xl:px-3"
                          aria-label={l.notes ? t(`Ubah catatan ${l.title}: ${l.notes}`, `Edit note for ${l.title}: ${l.notes}`) : t(`Tambah catatan untuk ${l.title}`, `Add note for ${l.title}`)}
                        >
                          <IconNote className="h-3.5 w-3.5 shrink-0" />
                          <span>{t("Catatan", "Note")}</span>
                        </button>
                        {onDiscount && (
                          <button
                            type="button"
                            onClick={() => onDiscount(l.uid)}
                            data-set={l.discount > 0 ? "discount" : undefined}
                            className="line-action h-11 shrink-0 gap-1 px-2.5 text-[12.5px] tabular-nums xl:gap-1.5 xl:px-3"
                            aria-label={l.discount > 0 ? t(`Ubah diskon ${l.title}`, `Edit discount for ${l.title}`) : t(`Beri diskon untuk ${l.title}`, `Add discount for ${l.title}`)}
                          >
                            <IconTag className="h-3.5 w-3.5 shrink-0" />
                            {l.discount > 0 ? `−${formatRupiah(l.discount)}` : t("Diskon", "Discount")}
                          </button>
                        )}
                        <div className="surface-inset ml-auto flex shrink-0 items-center rounded-xl p-0.5" role="group" aria-label={t(`Jumlah ${l.title}`, `Quantity for ${l.title}`)}>
                          <button
                            type="button"
                            onClick={() => onQty(l.uid, -1)}
                            aria-label={l.qty === 1 ? t(`Hapus ${l.title}`, `Remove ${l.title}`) : t(`Kurangi ${l.title}`, `Decrease ${l.title}`)}
                            className="h-12 w-12 rounded-[10px] text-xl font-medium transition-colors hover:bg-[color:var(--surface)] active:bg-[color:var(--row-press)]"
                          >
                            −
                          </button>
                          <span className="w-6 text-center text-sm font-semibold tabular-nums xl:w-7">{l.qty}</span>
                          <button
                            type="button"
                            onClick={() => onQty(l.uid, +1)}
                            disabled={l.qty >= l.maxQty}
                            aria-label={t(`Tambah ${l.title}`, `Increase ${l.title}`)}
                            className="h-12 w-12 rounded-[10px] text-xl font-medium transition-colors hover:bg-[color:var(--surface)] active:bg-[color:var(--row-press)] disabled:opacity-30"
                          >
                            +
                          </button>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>

      <footer className="hairline-t px-3.5 pb-3.5 pt-2.5 xl:px-4">
        {!empty && quote && parts.length > 0 && (
          <dl className="mb-2 space-y-0.5 text-[12.5px] tabular-nums">
            {parts.map((p) => (
              <div key={p.label} className="flex items-baseline justify-between gap-2">
                <dt className="ink-soft truncate">{p.label}</dt>
                <dd className={p.saving ? "font-semibold text-[color:var(--good)]" : "ink-soft font-medium"}>{p.value}</dd>
              </div>
            ))}
          </dl>
        )}
        <div className={`flex items-baseline justify-between gap-3 ${!empty && parts.length > 0 ? "hairline-t pt-2" : ""}`}>
          <span className="text-[14.5px] font-semibold">{bill && !empty ? t("Total tagihan", "Total bill") : "Total"}</span>
          <span className={`text-[28px] font-semibold leading-none tabular-nums tracking-[-0.025em] transition-opacity ${quoting ? "opacity-60" : ""}`}>
            {formatRupiah(total)}
          </span>
        </div>
        {error && (
          <p role="alert" className="notice notice-bad mt-2 text-sm">
            {error}
          </p>
        )}
        <div className="mt-2.5 flex gap-2">
          {sendFirst ? (
            <>
              <button type="button" onClick={handlePayClick} disabled={busy} className="btn-quiet min-h-[3.25rem] shrink-0 px-3.5 text-sm">
                {t("Bayar sekarang", "Pay now")}
              </button>
              <button
                type="button"
                onClick={handleSendClick}
                disabled={busy}
                aria-disabled={!!sendMissing || undefined}
                className="btn-accent min-h-[3.25rem] min-w-0 flex-1 px-3 text-[15px]"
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
                  className={`btn-quiet min-h-[3.25rem] shrink-0 px-3.5 text-sm ${noType ? "opacity-50" : ""}`}
                >
                  {context.kind === "open" ? t("Simpan", "Save") : t("Simpan dulu", "Hold")}
                </button>
              )}
              <button
                type="button"
                onClick={handlePayClick}
                disabled={busy || empty}
                aria-disabled={(!empty && !!payMissing) || undefined}
                className="btn-accent min-h-[3.25rem] min-w-0 flex-1 px-3 text-base"
              >
                {t("Bayar", "Pay")} {formatRupiah(total)}
              </button>
            </>
          )}
        </div>
        {sendFirst ? (
          sendMissing ? (
            <FormHint missing={sendMissing} className={attempted ? "!font-semibold !text-[color:var(--bad)]" : ""} />
          ) : (
            <p className="ink-soft mt-1.5 text-center text-[12px]">
              {t("Slip dan nota meja dicetak. Dibayar saat meja selesai.", "Slips and table bill print now. Pay when the table finishes.")}
            </p>
          )
        ) : (
          <FormHint missing={payMissing} className={attempted && !empty ? "!font-semibold !text-[color:var(--bad)]" : ""} />
        )}
      </footer>
    </section>
  );
}
