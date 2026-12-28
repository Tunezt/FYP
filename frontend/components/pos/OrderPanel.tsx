"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { IconClose, IconLock } from "@/components/icons";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { serviceHint, serviceLabel, taxLineLabel, type FreeOut } from "@/lib/pos";
import { Figure, FreeOutNote, Hint, Stepper, tableWord } from "@/components/pos/parts";
import type { QuoteState } from "@/components/pos/useQuote";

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
  /** After `discount`, what the cashier took off it. */
  lineTotal: number;
  discount: number;
  batch: number;
};

/** A free item a promo adds; the promo row under the list takes its price off. */
export type BonusPanelLine = { key: string; qty: number; title: string; promo: string; total: number };

export type PanelQuote = {
  subtotal: string;
  discount_total: string;
  promo_total: string;
  promos: { name: string }[];
  bonus_out?: FreeOut[];
  voucher_total: string;
  voucher_code: string | null;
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
  | { kind: "open"; id: string; title: string; order: string | null; source: "pos" | "menu"; dirty: boolean };

/** Keeps the line the cashier just touched in sight. A line that comes in from
 *  the menu, or is changed in a sheet, is scrolled to at once and lights up for
 *  a second. One changed with its own stepper waits until the tapping stops, so
 *  the button never moves away from under the finger. */
function useLineInView(contextKey: string, lines: PanelLine[]) {
  const boxRef = useRef<HTMLDivElement>(null);
  const seen = useRef<{ key: string; sigs: Map<string, string> } | null>(null);
  const own = useRef<string | null>(null);
  const hold = useRef<{ uid: string; until: number } | null>(null);
  const wait = useRef<number | undefined>(undefined);
  const [flash, setFlash] = useState<{ uid: string; n: number } | null>(null);

  function show(uid: string) {
    const box = boxRef.current;
    const row = box?.querySelector<HTMLElement>(`[data-uid="${CSS.escape(uid)}"]`);
    if (!box || !row || box.clientHeight === 0) return;
    // Clear of the soft edges of the list, not just inside it.
    const top = row.offsetTop - 28;
    const bottom = row.offsetTop + row.offsetHeight + 36;
    const at = box.scrollTop;
    const to = top < at || bottom - top > box.clientHeight ? top : bottom > at + box.clientHeight ? bottom - box.clientHeight : at;
    if (to === at) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.scrollTo({ top: to, behavior: still ? "auto" : "smooth" });
  }

  const sigs = lines.map((l) => [l.uid, JSON.stringify([l.title, l.modifiers, l.notes, l.qty, l.discount])] as [string, string]);
  const sigKey = JSON.stringify([contextKey, sigs]);
  useEffect(() => {
    const before = seen.current;
    seen.current = { key: contextKey, sigs: new Map(sigs) };
    const byStepper = own.current;
    own.current = null;
    if (!before || before.key !== contextKey) return;
    const changed = sigs.filter(([uid, sig]) => before.sigs.get(uid) !== sig).map(([uid]) => uid);
    // More than one at a time is a bill being loaded, not a tap on the menu.
    if (changed.length !== 1) return;
    const uid = changed[0];
    if (!before.sigs.has(uid) && sigs.length <= before.sigs.size) return;
    window.clearTimeout(wait.current);
    if (byStepper === uid) {
      wait.current = window.setTimeout(() => show(uid), 700);
      return;
    }
    hold.current = { uid, until: Date.now() + 3000 };
    setFlash((f) => ({ uid, n: (f?.n ?? 0) + 1 }));
    show(uid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sigKey]);
  useEffect(() => () => window.clearTimeout(wait.current), []);

  // A long order that was scrolled and then paid leaves its soft top edge
  // behind, because a scroll timeline keeps its last state once there is
  // nothing to scroll. A list that fits is marked, and drops its fades.
  const fits = () => {
    const box = boxRef.current;
    box?.toggleAttribute("data-fits", box.scrollHeight <= box.clientHeight);
  };
  useLayoutEffect(fits);

  // The total under the list grows a moment later (tax, a message), which
  // would push the new line out again.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const watch = new ResizeObserver(() => {
      fits();
      if (hold.current && Date.now() < hold.current.until) show(hold.current.uid);
    });
    watch.observe(box);
    return () => watch.disconnect();
  }, []);

  return {
    boxRef,
    flash,
    /** The cashier takes over the list: stop steering it. */
    letGo: () => {
      hold.current = null;
      window.clearTimeout(wait.current);
    },
    byStepper: (uid: string) => {
      own.current = uid;
    },
  };
}

/** The order being built, always in view on a wide till and in the drawer on a
 *  narrow one. A dine-in table's bill is *sent* to the Bar/Dapur as it grows and
 *  paid once at the end; everything else is paid at the counter. */
export function OrderPanel({
  context,
  lines,
  sentLines,
  bonusLines,
  quote,
  pricing,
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
  note,
  onNoteRead,
  error,
  blocked = false,
  busy,
}: {
  context: PanelContext;
  lines: PanelLine[];
  sentLines: SentPanelLine[];
  bonusLines: BonusPanelLine[];
  /** The server's price, or null while there is none for this order. */
  quote: PanelQuote;
  pricing: QuoteState;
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
  /** What changed on the server under the cashier's hands; stays until read. */
  note: string | null;
  /** Null for a note that may not be put away yet. */
  onNoteRead: (() => void) | null;
  error: string | null;
  /** The server would refuse this order as it stands (`error` says why): it is neither sent nor charged. */
  blocked?: boolean;
  busy: boolean;
}) {
  const { lang, isEn, t } = useLang();
  // Owner rule: required fields & order type turn red ONLY after a blocked
  // tap on Pay / Send / Hold, never on an untouched empty ticket.
  const [attempted, setAttempted] = useState(false);
  const { boxRef, flash, letGo, byStepper } = useLineInView(context.kind === "open" ? context.id : "new", lines);
  const tableRef = useRef<HTMLInputElement>(null);
  const [typingTable, setTypingTable] = useState(false);
  const ojolRef = useRef<HTMLInputElement>(null);

  const unsentCount = lines.reduce((n, l) => n + l.qty, 0);
  const sentCount = sentLines.reduce((n, l) => n + l.qty, 0);
  const empty = lines.length === 0 && sentLines.length === 0;
  // No total of our own: menu prices added up would leave out the tax. The very
  // first item keeps the empty look for the blink its price takes.
  const total = quote && !empty ? formatRupiah(quote.total) : null;
  const totalText = total ?? (empty || pricing === "brief" ? formatRupiah(0) : t("Menghitung…", "Calculating…"));
  const bill = orderType === "dine_in";
  const sendFirst = onSend !== null && lines.length > 0;
  const sendMissing = sendFirst && !tableLabel.trim() ? t("Isi nomor meja dulu", "Enter table number first") : null;
  // What the kitchen has on paper cannot lose its table: refused as Kirim refuses it.
  const holdMissing = !sendFirst && context.kind === "open" && context.dirty && bill && sentLines.length > 0 && !tableLabel.trim() ? t("Isi nomor meja dulu", "Enter table number first") : null;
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
    if (empty || (!payMissing && !sendMissing && !holdMissing)) setAttempted(false);
  }, [empty, payMissing, sendMissing, holdMissing]);

  useEffect(() => {
    setAttempted(false);
  }, [orderType]);

  const showTypeError = attempted && !empty && noType;
  const showTableError = attempted && bill && !tableLabel.trim();
  const tableFront = tableWord(tableLabel, typingTable, lang);
  const longTable = tableLabel.length + (tableFront ? tableFront.length + 1 : 0) > 13;
  const showOjolError = attempted && ojol && !externalRef.trim();

  function handlePayClick() {
    if (busy || !total || blocked) return;
    if (payMissing) {
      if (!empty) setAttempted(true);
      if (ojol && !externalRef.trim()) ojolRef.current?.focus();
      return;
    }
    onPay();
  }

  function handleSendClick() {
    if (busy || !onSend || blocked) return;
    if (sendMissing) {
      setAttempted(true);
      tableRef.current?.focus();
      return;
    }
    onSend();
  }

  function handleHoldClick() {
    if (busy || !onHold) return;
    if (noType || holdMissing) {
      setAttempted(true);
      if (holdMissing) tableRef.current?.focus();
      return;
    }
    onHold();
  }

  // Aligned ledger lines (Toast Now check anatomy); hide Subtotal when equal to Total.
  const parts: { label: string; value: string; saving?: boolean }[] = quote
    ? ([
        Number(quote.subtotal) !== Number(quote.total) ? { label: "Subtotal", value: formatRupiah(quote.subtotal) } : null,
        Number(quote.discount_total) > 0 ? { label: t("Diskon", "Discount"), value: `−${formatRupiah(quote.discount_total)}`, saving: true } : null,
        Number(quote.promo_total) > 0 ? { label: ["Promo", quote.promos.map((p) => p.name).join(", ")].filter(Boolean).join(" · "), value: `−${formatRupiah(quote.promo_total)}`, saving: true } : null,
        Number(quote.voucher_total) > 0 ? { label: `Voucher ${quote.voucher_code ?? ""}`, value: `−${formatRupiah(quote.voucher_total)}`, saving: true } : null,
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
          context.order ?? (context.source === "menu" ? t("Dari QR", "From QR") : t("Disimpan di kasir", "Held at POS")),
          t("belum dibayar", "unpaid"),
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
            <h2 className={`font-bold leading-tight tracking-[-0.025em] [overflow-wrap:anywhere] ${title.length > 14 ? "text-[20px]" : "text-[24px] min-[1200px]:text-[26px]"}`}>{title}</h2>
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
        {subtitle && <p className="ink-soft text-[14px] font-medium leading-snug">{subtitle}</p>}
      </header>

      <div className={`till-pad flex-none ${context.kind === "new" ? "mt-1" : "mt-3"}`}>
        {onOrderType && (
          <fieldset>
            <legend className="mb-2 flex items-baseline gap-3 text-[14px] font-semibold">
              {t("Jenis pesanan", "Order type")}
              {noType ? (
                <span className={showTypeError ? "font-semibold text-[color:var(--bad)]" : "ink-soft font-medium"}>
                  {showTypeError ? t("pilih dulu", "choose one first") : t("wajib dipilih", "required")}
                </span>
              ) : (
                serviceHint(orderType, lang) && <span className="ink-soft font-medium">{serviceHint(orderType, lang)}</span>
              )}
            </legend>
            <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${orderTypes.length}, minmax(0, 1fr))` }}>
              {orderTypes.map((ot) => (
                <button
                  key={ot}
                  type="button"
                  onClick={() => onOrderType(ot)}
                  aria-pressed={orderType === ot}
                  data-invalid={showTypeError || undefined}
                  title={serviceHint(ot, lang)}
                  className="till-btn min-w-0 !px-1 !text-[14px] min-[1200px]:!text-[15px]"
                >
                  {serviceLabel(ot, lang)}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        <div className={`flex gap-2.5 ${onOrderType ? "mt-2" : ""}`}>
          {bill && (
            <span className={`relative shrink-0 font-semibold ${longTable ? "w-[11.75rem] text-[14px]" : "w-[10.5rem] text-[16px]"}`}>
              <input
                ref={tableRef}
                value={tableLabel}
                onChange={(e) => onTableLabel(e.target.value.slice(0, 20))}
                onFocus={() => setTypingTable(true)}
                onBlur={() => setTypingTable(false)}
                className={`till-field !font-semibold ${longTable ? "!text-[14px]" : ""} ${tableFront ? "till-field-table" : ""} ${showTableError ? "placeholder:!text-[color:var(--bad)]" : ""}`}
                placeholder={t("Nomor meja", "Table number")}
                aria-label={t("Nomor meja", "Table number")}
                aria-required="true"
                aria-invalid={showTableError || undefined}
              />
              {/* A bare number reads as a table; what is typed and saved stays the number. */}
              {tableFront && (
                <span data-table-word aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2">
                  {tableFront}
                </span>
              )}
            </span>
          )}
          {ojol && (
            <input
              ref={ojolRef}
              value={externalRef}
              onChange={(e) => onExternalRef(e.target.value.slice(0, 40))}
              className="till-field !w-[10rem] shrink-0 !font-semibold min-[1200px]:!w-[11.5rem]"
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
            placeholder={bill && longTable ? t("Nama", "Name") : ojol || bill ? t("Nama (opsional)", "Name (optional)") : t("Nama pelanggan (opsional)", "Customer name (optional)")}
            aria-label={t("Nama pelanggan", "Customer name")}
          />
        </div>
      </div>

      <div className="till-pad mt-3 flex-none">
        <div className="till-line" />
      </div>

      <div ref={boxRef} onPointerDown={letGo} onWheel={letGo} className="till-scroll till-pad relative flex-1">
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
                <p className={`pb-2 pt-3 text-[15px] font-semibold text-[color:var(--good)] ${line}`}>{t("Sudah dikirim", "Sent")} · <span className="tabular-nums">{sentCount}</span></p>
                <ul>
                  {sentLines.map((l) => (
                    <li key={l.uid} className={`flex items-start gap-3 py-3 last:border-b-0 ${line}`}>
                      <span className="w-7 shrink-0 text-[17px] font-semibold tabular-nums">{l.qty}×</span>
                      <div className="min-w-0 flex-1">
                        <p className="text-[17px] font-semibold leading-snug">{l.title}</p>
                        {(l.modifiers.length > 0 || l.notes) && (
                          <p className="ink-soft text-[14px] font-medium leading-snug">
                            {l.modifiers.join(", ")}
                            {l.notes && <span className="font-semibold text-[color:var(--ink)]">{l.modifiers.length > 0 ? " · " : ""}“{l.notes}”</span>}
                          </p>
                        )}
                        <p className="ink-soft mt-1 flex items-center gap-1.5 text-[14px] font-medium">
                          <IconLock className="h-3.5 w-3.5 shrink-0" /> {l.batch > 1 ? t(`Tambahan ${l.batch - 1}`, `Add-on ${l.batch - 1}`) : t("Kiriman pertama", "First batch")}
                          {l.discount > 0 && <span className="tabular-nums">· {t("diskon", "discount")} {formatRupiah(l.discount)}</span>}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end">
                        <p className="text-[17px] font-semibold tabular-nums">{formatRupiah(l.lineTotal)}</p>
                        <button type="button" onClick={() => onCancelSent(l.uid)} disabled={busy} data-tone="bad" className="till-text -mb-2.5 -mr-3 !text-[14px]">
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
                  <p className={`pb-2 pt-4 ${line}`}><span className="till-pill" data-tone="warn">{t("Belum dikirim", "Not sent yet")}</span></p>
                )}
                <ul>
                  {lines.map((l) => {
                    const plain = l.modifiers.length === 0 && !l.notes;
                    const counted = (
                      <>
                        {l.qty > 1 && (
                          <span className="tabular-nums">
                            {l.qty} × {formatRupiah(l.unitPrice)}
                          </span>
                        )}
                        {l.qty >= l.maxQty && (
                          <span className="font-semibold text-[color:var(--warn)]" title={t("Stok tidak cukup untuk menambah lagi", "Not enough stock to add more")}>
                            {l.qty > l.maxQty ? t("Stok tidak cukup", "Not enough stock") : t("Sisa stok terakhir", "Last in stock")}
                          </span>
                        )}
                      </>
                    );
                    return (
                      <li key={l.uid} data-uid={l.uid} className={`till-line-new relative isolate pb-1 pt-1.5 last:border-b-0 ${line}`}>
                        {flash?.uid === l.uid && <span key={flash.n} className="till-line-flash" aria-hidden />}
                        <div className="flex items-baseline gap-3">
                          <button
                            type="button"
                            onClick={() => onEdit(l.uid)}
                            className="-mt-1.5 min-w-0 flex-1 rounded-lg pt-1.5 text-left text-[17px] font-semibold leading-snug [overflow-wrap:anywhere]"
                            aria-label={t(`Ubah ${l.title}`, `Edit ${l.title}`)}
                          >
                            {l.title}
                            {l.guest && <>{" "}<span className="pill-quiet align-middle">{l.guest}</span></>}
                          </button>
                          <p className="shrink-0 text-right text-[17px] font-semibold leading-snug tabular-nums">{formatRupiah(l.unitPrice * l.qty - l.discount)}</p>
                        </div>
                        {/* What was chosen sits under the name; what can be done, in one row below it.
                            On a plain item the price per piece comes in beside the stepper, not
                            above it: tapping + must never move the +. */}
                        {!plain && (
                          <div className="ink-soft flex flex-wrap gap-x-3 text-[14px] font-medium leading-snug" onClick={() => onEdit(l.uid)}>
                            {l.modifiers.length > 0 && <span>{l.modifiers.join(", ")}</span>}
                            {l.notes && <span className="font-semibold text-[color:var(--ink)] [overflow-wrap:anywhere]">“{l.notes}”</span>}
                            {counted}
                          </div>
                        )}
                        <div className="flex items-start gap-3">
                          <div className="min-w-0 flex-1">
                            {plain && <div className="ink-soft flex min-h-1.5 flex-wrap gap-x-3 text-[14px] font-medium leading-snug">{counted}</div>}
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => (l.hasOptions ? onEdit(l.uid) : onNote(l.uid))}
                                data-on={!!l.notes}
                                className="till-line-act"
                                aria-label={
                                  l.hasOptions
                                    ? t(`Ubah pilihan dan catatan ${l.title}`, `Edit options and note for ${l.title}`)
                                    : l.notes
                                      ? t(`Catatan ${l.title}: ${l.notes}`, `Note for ${l.title}: ${l.notes}`)
                                      : t(`Catatan untuk ${l.title}`, `Note for ${l.title}`)
                                }
                              >
                                {l.hasOptions ? t("Ubah", "Edit") : t("Catatan", "Note")}
                              </button>
                              {onDiscount && (
                                <button
                                  type="button"
                                  onClick={() => onDiscount(l.uid)}
                                  data-on={l.discount > 0}
                                  className="till-line-act tabular-nums"
                                  aria-label={l.discount > 0 ? t(`Diskon ${l.title}: ${formatRupiah(l.discount)}`, `Discount for ${l.title}: ${formatRupiah(l.discount)}`) : t(`Diskon untuk ${l.title}`, `Discount for ${l.title}`)}
                                >
                                  {/* On a narrow panel the amount alone says it. */}
                                  <span className={l.discount > 0 ? "max-[1199px]:hidden" : undefined}>{t("Diskon", "Discount")}</span>
                                  {l.discount > 0 && <span>−{formatRupiah(l.discount)}</span>}
                                </button>
                              )}
                            </div>
                          </div>
                          <span className={`flex-none ${plain ? "mt-1.5" : ""}`}>
                            <Stepper
                              size="sm"
                              qty={l.qty}
                              min={0}
                              max={l.maxQty}
                              onChange={(d) => {
                                byStepper(l.uid);
                                onQty(l.uid, d);
                              }}
                              label={t(`Jumlah ${l.title}`, `Quantity for ${l.title}`)}
                              less={l.qty === 1 ? t(`Hapus ${l.title}`, `Remove ${l.title}`) : t(`Kurangi ${l.title}`, `Decrease ${l.title}`)}
                              more={t(`Tambah ${l.title}`, `Increase ${l.title}`)}
                            />
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            {bonusLines.length > 0 && (
              <ul>
                {bonusLines.map((l) => (
                  <li key={l.key} className="flex items-start gap-3 border-t border-[color:var(--border)] py-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-[17px] font-semibold leading-snug">{l.qty > 1 ? `${l.qty}× ` : ""}{l.title}</p>
                      <p className="text-[14px] font-medium leading-snug text-[color:var(--good)]">{t("Gratis", "Free")} · {l.promo}</p>
                    </div>
                    <p className="shrink-0 text-[17px] font-semibold tabular-nums">{formatRupiah(l.total)}</p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      {notice && <div className="till-pad flex-none pb-3 pt-2">{notice}</div>}

      <footer className="till-pad flex-none pb-2.5">
        <div className="till-line pt-3.5" />
        {!empty && quote && parts.length > 0 && (
          <dl className="mb-1.5 space-y-0.5">
            {parts.map((p) => (
              <Figure key={p.label} label={p.label} value={p.value} tone={p.saving ? "good" : undefined} />
            ))}
          </dl>
        )}
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[17px] font-bold">{bill && !empty ? t("Total tagihan", "Total bill") : "Total"}</span>
          <span
            className={`leading-[1.2] tabular-nums tracking-[-0.03em] transition-opacity ${total ? "text-[30px] font-bold min-[1200px]:text-[32px]" : "ink-soft text-[24px] font-semibold"} ${total && pricing === "brief" ? "opacity-60" : ""}`}
          >
            {totalText}
          </span>
        </div>
        {!empty && <FreeOutNote rows={quote?.bonus_out} className="mt-2" />}
        {note && (
          <div role="status" className={`till-notice mt-2 ${onNoteRead ? "flex items-start gap-1 !pr-1" : ""}`} data-tone="warn">
            <span className="min-w-0 flex-1">{note}</span>
            {onNoteRead && (
              <button type="button" onClick={onNoteRead} aria-label={t("Tutup pesan", "Dismiss message")} className="till-text -my-2.5 shrink-0 !px-[13px] !text-[color:var(--warn)]">
                <IconClose className="h-[18px] w-[18px]" />
              </button>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="till-notice mt-2" data-tone="bad">
            {error}
          </p>
        )}
        <div className="mt-2.5 flex items-start gap-2.5">
          {sendFirst ? (
            <>
              <button type="button" onClick={handlePayClick} disabled={busy || !total || blocked} className="till-btn till-btn-lg shrink-0 !px-3 !text-[15px] min-[1200px]:!px-3.5 min-[1200px]:!text-[16px]">
                {t("Bayar sekarang", "Pay now")}
              </button>
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={handleSendClick}
                  disabled={busy || blocked}
                  aria-disabled={!!sendMissing || undefined}
                  data-tone="primary"
                  className="till-btn till-btn-lg w-full whitespace-nowrap !px-1.5 !text-[15px] min-[1200px]:!px-3 min-[1200px]:!text-[17px]"
                >
                  {t(`Kirim ke dapur/bar · ${unsentCount}`, `Send to bar/kitchen · ${unsentCount}`)}
                </button>
                {sendMissing && <Hint missing={sendMissing} blocked={attempted} />}
              </div>
            </>
          ) : (
            <>
              {onHold && (bill ? context.kind === "open" && context.dirty && sentLines.length > 0 : lines.length > 0) && (
                <button
                  type="button"
                  onClick={handleHoldClick}
                  disabled={busy}
                  aria-disabled={noType || !!holdMissing || undefined}
                  className="till-btn till-btn-lg shrink-0 !text-[16px]"
                >
                  {context.kind === "open" ? t("Simpan", "Save") : t("Simpan dulu", "Hold")}
                </button>
              )}
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={handlePayClick}
                  disabled={busy || !total || blocked}
                  aria-disabled={!!payMissing || undefined}
                  data-tone="primary"
                  className="till-btn till-btn-lg w-full !px-3"
                >
                  {t("Bayar", "Pay")}
                  {total ? ` ${total}` : ""}
                </button>
                {payMissing && <Hint missing={payMissing} blocked={attempted && !empty} />}
              </div>
            </>
          )}
        </div>
        {/* What is missing sits under the button it blocks; a plain remark spans the panel. */}
        {sendFirst
          ? !sendMissing && <Hint missing={null}>{t("Dibayar saat meja selesai.", "Pay when the table finishes.")}</Hint>
          : holdMissing ? <Hint missing={holdMissing} blocked={attempted} /> : !payMissing && <Hint missing={null}>{!bill || sentLines.length === 0 ? null : onClose ? t("Tutup ringkasan ini untuk menambah menu", "Close this summary to add more") : t("Ketuk menu di kiri untuk menambah", "Tap the menu on the left to add more")}</Hint>}
      </footer>
    </section>
  );
}
