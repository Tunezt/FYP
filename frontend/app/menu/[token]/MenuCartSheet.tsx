"use client";

import { useEffect, useRef, useState } from "react";
import { FormHint } from "@/components/FormHint";
import { IconClock, IconNote, IconPlus } from "@/components/icons";
import { Figure, MoonSpinner, SlideIndicator, shake } from "@/components/motion";
import { displayName, isQuickAdd } from "@/lib/choices";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { taxLineLabel } from "@/lib/pos";
import { GuestSheet } from "./GuestSheet";
import { IconMinus, IconTrash } from "./menuIcons";
import { linePrice, type CartLine, type OrderType, type Quote } from "./menuTypes";

export function MenuCartSheet({
  open,
  cart,
  adding,
  orderType,
  table,
  name,
  note,
  quote,
  quoteError,
  submitError,
  busy,
  onClose,
  onEditLine,
  onChangeQty,
  onOrderType,
  onTable,
  onName,
  onNote,
  onRetryQuote,
  onSubmit,
}: {
  open: boolean;
  cart: CartLine[];
  adding: { table: string | null; orderNo: string | null } | null;
  orderType: OrderType;
  table: string;
  name: string;
  note: string;
  quote: Quote | null;
  quoteError: string | null;
  submitError: string | null;
  busy: boolean;
  onClose: () => void;
  onEditLine: (line: CartLine) => void;
  onChangeQty: (uid: string, delta: number) => void;
  onOrderType: (kind: OrderType) => void;
  onTable: (value: string) => void;
  onName: (value: string) => void;
  onNote: (value: string) => void;
  onRetryQuote: () => void;
  onSubmit: () => void;
}) {
  const { lang, isEn, t } = useLang();
  const [triedSubmit, setTriedSubmit] = useState(false);
  const tableRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) setTriedSubmit(false);
  }, [open]);

  const count = cart.reduce((n, l) => n + l.qty, 0);
  const estimate = cart.reduce((s, l) => s + linePrice(l) * l.qty, 0);
  const empty = cart.length === 0;
  const needsTable = !adding && orderType === "dine_in" && !table.trim();
  const tableInvalid = triedSubmit && needsTable;
  const quoting = !empty && !quote && !quoteError;

  const hasExtras =
    quote !== null &&
    (Number(quote.service_charge) > 0 ||
      Number(quote.tax_total) > 0 ||
      Number(quote.rounding) !== 0);

  function handlePrimaryClick() {
    if (empty || busy || !quote) return;
    if (needsTable) {
      setTriedSubmit(true);
      const el = tableRef.current;
      if (el) {
        const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "center" });
        el.focus({ preventScroll: true });
        shake(el);
      }
      return;
    }
    onSubmit();
  }

  const footer = empty ? (
    <button
      type="button"
      onClick={onClose}
      className="btn-accent menu-press min-h-[3.25rem] w-full text-[15px]"
    >
      {t("Kembali ke menu", "Back to menu")}
    </button>
  ) : (
    <>
      {quote && hasExtras && (
        <dl className="mb-2 space-y-1 text-[13px]">
          <div className="flex justify-between gap-3">
            <dt className="ink-soft">Subtotal</dt>
            <dd className="tabular-nums text-[color:var(--ink)]">
              {formatRupiah(quote.subtotal)}
            </dd>
          </div>
          {Number(quote.service_charge) > 0 && (
            <div className="flex justify-between gap-3">
              <dt className="ink-soft">Service</dt>
              <dd className="tabular-nums text-[color:var(--ink)]">
                {formatRupiah(quote.service_charge)}
              </dd>
            </div>
          )}
          {Number(quote.tax_total) > 0 && (
            <div className="flex justify-between gap-3">
              <dt className="ink-soft">
                {taxLineLabel(quote.tax_label, quote.tax_rate, quote.tax_inclusive, lang)}
              </dt>
              <dd className="tabular-nums text-[color:var(--ink)]">
                {formatRupiah(quote.tax_total)}
              </dd>
            </div>
          )}
          {Number(quote.rounding) !== 0 && (
            <div className="flex justify-between gap-3">
              <dt className="ink-soft">{t("Pembulatan", "Rounding")}</dt>
              <dd className="tabular-nums text-[color:var(--ink)]">
                {formatRupiah(quote.rounding)}
              </dd>
            </div>
          )}
        </dl>
      )}

      <div className={`flex items-baseline justify-between gap-3 ${hasExtras ? "hairline-t pt-2" : ""}`}>
        <span className="text-[14px] font-medium text-[color:var(--ink-soft)]">Total</span>
        <span
          className={`refetch text-[24px] font-semibold leading-none tabular-nums tracking-[-0.02em] text-[color:var(--ink)]`}
          data-stale={!quote ? "true" : "false"}
        >
          <Figure value={Number(quote?.total ?? estimate)} quick />
        </span>
      </div>

      <p className="mt-2 flex items-start gap-2 rounded-xl bg-[color:var(--surface-inset)] px-3 py-2 text-[12.5px] leading-snug text-[color:var(--ink-soft)]">
        <IconClock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[color:var(--ink-faint)]" />
        <span>
          {adding || orderType === "dine_in"
            ? t(
                "Belum dibayar. Kasir konfirmasi & kirim ke dapur/bar, nota diantar ke meja. Bayar di kasir sebelum pulang.",
                "Unpaid. Staff confirm and send to the bar/kitchen, bringing a table bill. Pay at the counter before leaving."
              )
            : t(
                "Belum dibayar. Sebutkan nomor pesanan & bayar di kasir. Pesanan dibuat setelah dibayar.",
                "Unpaid. Give your order number and pay at the counter. Preparation starts once paid."
              )}
        </span>
      </p>

      {submitError ? (
        <p role="alert" className="notice notice-bad mt-2.5 text-[13.5px] leading-snug">
          {submitError}
        </p>
      ) : quoteError ? (
        <div role="alert" className="notice notice-bad mt-2.5 flex items-center justify-between gap-2 text-[13.5px] leading-snug">
          <span className="min-w-0 flex-1">{quoteError}</span>
          <button
            type="button"
            onClick={onRetryQuote}
            className="btn-quiet menu-press min-h-[2.75rem] shrink-0 px-3.5 py-1.5 text-[12.5px] font-semibold"
          >
            {t("Coba lagi", "Retry")}
          </button>
        </div>
      ) : null}

      <button
        type="button"
        onClick={handlePrimaryClick}
        disabled={busy || quoting || !quote}
        aria-disabled={needsTable || undefined}
        className={`${
          needsTable && !busy && quote ? "menu-cta-pending font-semibold" : "btn-accent"
        } menu-press mt-3 inline-flex min-h-[3.25rem] w-full items-center justify-center gap-2 px-5 py-3 text-[15.5px]`}
      >
        {busy ? (
          <>
            <MoonSpinner className="h-4 w-4" />
            <span>{t("Mengirim…", "Sending…")}</span>
          </>
        ) : quoting ? (
          <span>{t("Menghitung total…", "Calculating total…")}</span>
        ) : adding ? (
          <span>{t("Tambahkan ke pesanan", "Add to order")}</span>
        ) : (
          <span>{t("Kirim pesanan", "Submit order")}</span>
        )}
      </button>
      <FormHint
        missing={
          needsTable
            ? t("Isi nomor meja dulu ya", "Please enter your table number")
            : null
        }
        className={tableInvalid ? "!text-[color:var(--bad)] font-medium" : ""}
      />
    </>
  );

  return (
    <GuestSheet
      open={open}
      onClose={onClose}
      busy={busy}
      title={t("Pesanan kamu", "Your order")}
      subtitle={
        !empty ? (
          <p className="ink-soft text-[13px]">
            <span className="tabular-nums">{count}</span>{" "}
            {isEn ? (count === 1 ? "item" : "items") : "item"}
          </p>
        ) : undefined
      }
      headerExtra={
        !empty && !busy ? (
          <button
            type="button"
            onClick={onClose}
            className="btn-quiet menu-press min-h-[2.75rem] gap-1 px-3.5 py-1.5 text-[13px] font-semibold"
          >
            <IconPlus className="h-3.5 w-3.5" />
            <span>{t("Tambah", "Add")}</span>
          </button>
        ) : undefined
      }
      closeLabel={t("Kembali ke menu", "Back to menu")}
      footer={footer}
      bodyClassName={empty ? "pb-2" : "pb-3"}
    >
      {empty ? (
        <div className="py-6 text-left">
          <p className="text-[16px] font-semibold tracking-[-0.015em] text-[color:var(--ink)]">
            {t("Pesananmu masih kosong", "Your order is empty")}
          </p>
          <p className="ink-soft mt-1 text-[14px] leading-relaxed">
            {t(
              "Kembali ke menu untuk memilih makanan atau minuman.",
              "Go back to the menu to pick food or drinks."
            )}
          </p>
        </div>
      ) : (
        <>
          <ul className="hairline-t">
            {cart.map((l) => {
              const unit = linePrice(l);
              const editLabel =
                isQuickAdd(l.item) && !l.notes
                  ? t("Tambah catatan", "Add note")
                  : t("Ubah", "Edit");
              return (
                <li key={l.uid} className="hairline-b flex items-start gap-3 py-1.5">
                  <button
                    type="button"
                    onClick={() => onEditLine(l)}
                    className="flex min-h-[3rem] min-w-0 flex-1 flex-col justify-center py-1 text-left"
                  >
                    <p className="text-[15.5px] font-semibold leading-snug text-[color:var(--ink)]">
                      {displayName(l.item, l.variant)}
                    </p>
                    {l.modifiers.length > 0 && (
                      <p className="ink-soft mt-0.5 text-[13px] leading-snug">
                        {l.modifiers.map((m) => m.name).join(", ")}
                      </p>
                    )}
                    {l.notes && (
                      <p
                        className="mt-1 flex items-center gap-1 text-[13px] leading-snug"
                        style={{ color: "var(--warn)" }}
                      >
                        <IconNote className="h-3.5 w-3.5 shrink-0" />
                        <span className="break-words">{l.notes}</span>
                      </p>
                    )}
                    <p className="ink-faint mt-1 text-[12px]">
                      {l.qty > 1 ? <span className="tabular-nums">{formatRupiah(unit)} · </span> : ""}
                      <span className="font-medium underline decoration-[color:var(--border)] underline-offset-2">
                        {editLabel}
                      </span>
                    </p>
                  </button>
                  <div className="flex shrink-0 flex-col items-end gap-1.5 pt-0.5">
                    <p className="text-[15px] font-semibold tabular-nums text-[color:var(--ink)]">
                      {formatRupiah(unit * l.qty)}
                    </p>
                    <div className="surface-inset flex h-12 items-center overflow-hidden rounded-full ring-1 ring-inset ring-[color:var(--border)]">
                      <button
                        type="button"
                        onClick={() => onChangeQty(l.uid, -1)}
                        aria-label={
                          l.qty === 1
                            ? t(`Kurangi ${l.item.name} (hapus)`, `Decrease ${l.item.name} (remove)`)
                            : t(`Kurangi ${l.item.name}`, `Decrease ${l.item.name}`)
                        }
                        className="menu-stepper-btn menu-press flex h-12 w-12 items-center justify-center rounded-full text-[color:var(--ink)]"
                      >
                        <span
                          aria-hidden
                          className="menu-stepper-disc flex h-10 w-10 items-center justify-center rounded-full"
                        >
                          {l.qty === 1 ? (
                            <IconTrash className="h-4 w-4 text-[color:var(--ink-soft)]" />
                          ) : (
                            <IconMinus className="h-4 w-4" />
                          )}
                        </span>
                      </button>
                      <span className="min-w-[1.5rem] text-center text-[14.5px] font-semibold tabular-nums text-[color:var(--ink)]">
                        {l.qty}
                      </span>
                      <button
                        type="button"
                        onClick={() => onChangeQty(l.uid, 1)}
                        disabled={l.qty >= 99}
                        aria-label={t(`Tambah ${l.item.name}`, `Increase ${l.item.name}`)}
                        className="menu-stepper-btn menu-press flex h-12 w-12 items-center justify-center rounded-full text-[color:var(--ink)] disabled:cursor-not-allowed disabled:opacity-30"
                      >
                        <span
                          aria-hidden
                          className="menu-stepper-disc flex h-10 w-10 items-center justify-center rounded-full"
                        >
                          <IconPlus className="h-4 w-4" />
                        </span>
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="mt-2.5">
            {adding ? (
              <p className="rounded-2xl bg-[color:var(--surface-inset)] px-4 py-3 text-[13.5px] font-medium text-[color:var(--ink-soft)]">
                {isEn
                  ? `Adding to order${adding.orderNo ? ` #${adding.orderNo}` : ""}${adding.table ? ` · ${adding.table}` : ""}.`
                  : `Ditambahkan ke pesanan${adding.orderNo ? ` #${adding.orderNo}` : ""}${adding.table ? ` · ${adding.table}` : ""}.`}
              </p>
            ) : (
              <>
                <div
                  className="segmented has-slide grid w-full grid-cols-2 gap-[3px]"
                  role="group"
                  aria-label={t("Makan di mana", "Dining option")}
                >
                  <SlideIndicator className="segmented-thumb" watch={orderType} />
                  {(
                    [
                      ["dine_in", t("Makan di sini", "Dine-in")],
                      ["takeaway", t("Bawa pulang", "Takeaway")],
                    ] as [OrderType, string][]
                  ).map(([kind, label]) => (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => onOrderType(kind)}
                      aria-pressed={orderType === kind}
                      data-slide-active={orderType === kind}
                      className="segmented-item min-h-[3rem]"
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                  {orderType === "dine_in" && (
                    <div>
                      {/* Owner decision 2 Dec: required fields turn red only after a blocked submit tap. */}
                      <p className="mb-1 flex items-baseline gap-1 px-1 text-[12px]" aria-hidden>
                        <span
                          className={`font-medium ${
                            tableInvalid ? "text-[color:var(--bad)]" : "ink-soft"
                          }`}
                        >
                          {t("Nomor meja", "Table number")}
                        </span>
                        <span className={tableInvalid ? "text-[color:var(--bad)]" : "ink-faint"}>
                          · {t("wajib", "required")}
                        </span>
                      </p>
                      <input
                        ref={tableRef}
                        value={table}
                        onChange={(e) => onTable(e.target.value.slice(0, 20))}
                        enterKeyHint="next"
                        autoComplete="off"
                        className="field"
                        placeholder={t("mis. 12", "e.g. 12")}
                        aria-required="true"
                        aria-invalid={tableInvalid || undefined}
                        aria-label={t("Nomor meja", "Table number")}
                      />
                    </div>
                  )}
                  <div className={orderType === "dine_in" ? "" : "col-span-2"}>
                    <p className="mb-1 flex items-baseline gap-1 px-1 text-[12px]" aria-hidden>
                      <span className="ink-soft font-medium">{t("Nama", "Name")}</span>
                      <span className="ink-faint">· {t("opsional", "optional")}</span>
                    </p>
                    <input
                      value={name}
                      onChange={(e) => onName(e.target.value.slice(0, 60))}
                      enterKeyHint="next"
                      autoComplete="given-name"
                      className="field"
                      placeholder={t("Untuk dipanggil", "So we can call you")}
                      aria-label={t("Nama", "Name")}
                    />
                  </div>
                </div>
              </>
            )}

            <div className="mt-2">
              <p className="mb-1 flex items-baseline gap-1 px-1 text-[12px]" aria-hidden>
                <span className="ink-soft font-medium">
                  {t("Pesan untuk dapur", "Note for kitchen")}
                </span>
                <span className="ink-faint">· {t("opsional", "optional")}</span>
              </p>
              <input
                value={note}
                onChange={(e) => onNote(e.target.value.slice(0, 200))}
                enterKeyHint="done"
                className="field"
                placeholder={t("mis. jangan pedas, alergi kacang", "e.g. not spicy, nut allergy")}
                aria-label={t("Pesan untuk dapur", "Note for kitchen")}
              />
            </div>
          </div>
        </>
      )}
    </GuestSheet>
  );
}
