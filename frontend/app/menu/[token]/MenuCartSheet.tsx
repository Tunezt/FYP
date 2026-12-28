"use client";

import { useEffect, useRef, useState } from "react";
import { DishPhoto } from "@/components/DishPhoto";
import { FormHint } from "@/components/FormHint";
import { IconClose, IconNote, IconPlus } from "@/components/icons";
import { Figure, MoonSpinner, SlideIndicator, shake } from "@/components/motion";
import { displayName, isQuickAdd } from "@/lib/choices";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { taxLineLabel } from "@/lib/pos";
import { GuestSheet } from "./GuestSheet";
import { IconMinus, IconTrash } from "./menuIcons";
import { freeOutText, linePrice, signedRupiah, tableName, type CartLine, type OrderType, type Quote } from "./menuTypes";
import { TablePad } from "./TablePad";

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
  notice,
  onNoticeRead,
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
  /** What changed in the bag without the guest: a dish that is gone, a new price. */
  notice: string | null;
  onNoticeRead: () => void;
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
  const [pad, setPad] = useState(false);
  const tableRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) {
      setTriedSubmit(false);
      setPad(false);
    }
  }, [open]);

  const count = cart.reduce((n, l) => n + l.qty, 0);
  const empty = cart.length === 0;
  const needsTable = !adding && orderType === "dine_in" && !table.trim();
  const tableInvalid = triedSubmit && needsTable;
  const quoting = !empty && !quote && !quoteError;

  // While a changed bag is being priced again, the last rows stay, dimmed like
  // the total, so nothing under the guest's thumb jumps.
  const lastQuote = useRef(quote);
  if (quote) lastQuote.current = quote;
  const priced = quote ?? (quoteError ? null : lastQuote.current);
  const hasExtras =
    priced !== null &&
    (Number(priced.promo_total ?? 0) !== 0 ||
      Number(priced.service_charge) !== 0 ||
      Number(priced.tax_total) !== 0 ||
      Number(priced.rounding) !== 0);

  function handlePrimaryClick() {
    if (empty || busy || !quote) return;
    if (needsTable) {
      setTriedSubmit(true);
      const el = tableRef.current;
      if (el) {
        const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "center" });
        shake(el);
      }
      return;
    }
    onSubmit();
  }

  // On a bill that goes down, its tax goes down too.
  const money = (amount: string) => (Number(amount) < 0 ? signedRupiah(amount) : formatRupiah(amount));
  const total = Number(quote?.total ?? 0);
  const row = (label: string, value: string, saving = false) => (
    <div className="flex justify-between gap-3">
      <dt className="min-w-0 text-[#555860]">{label}</dt>
      <dd className={`shrink-0 font-[560] ${saving ? "text-[color:var(--good)]" : ""}`}>{value}</dd>
    </div>
  );

  // By the total it changed, right above the button, which stays where it is.
  const changed = notice && (
    <div role="status" className="gm-notice mt-2.5" data-tone="warn">
      <p className="min-w-0 flex-1">{notice}</p>
      <button type="button" onClick={onNoticeRead} aria-label={t("Tutup pemberitahuan", "Dismiss notice")}>
        <IconClose className="h-[18px] w-[18px]" />
      </button>
    </div>
  );

  const footer = empty ? (
    <>
      {changed}
      <button type="button" onClick={onClose} className={`gm-cta gm-press ${changed ? "mt-2.5" : ""}`}>
        {t("Kembali ke menu", "Back to menu")}
      </button>
    </>
  ) : (
    <>
      {/* Pinned with the total: the tax is read before the order is sent. */}
      {priced && hasExtras && (
        <dl
          className="space-y-px pb-1 text-[15px] font-medium leading-[19px] transition-opacity duration-200"
          style={{ opacity: quote ? 1 : 0.55 }}
        >
          {row("Subtotal", formatRupiah(priced.subtotal))}
          {Number(priced.promo_total ?? 0) !== 0 &&
            row(["Promo", priced.promos?.join(", ")].filter(Boolean).join(" · "), signedRupiah(-Number(priced.promo_total)), Number(priced.promo_total) > 0)}
          {Number(priced.service_charge) !== 0 && row("Service", money(priced.service_charge))}
          {Number(priced.tax_total) !== 0 &&
            row(
              taxLineLabel(priced.tax_label, priced.tax_rate, priced.tax_inclusive, lang),
              money(priced.tax_total)
            )}
          {Number(priced.rounding) !== 0 && row(t("Pembulatan", "Rounding"), signedRupiah(priced.rounding))}
        </dl>
      )}
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[17px] font-[650]">{total < 0 ? t("Tagihan meja turun", "Table bill goes down") : "Total"}</span>
        <span
          className="gm-sum"
          data-stale={!quote ? "true" : "false"}
        >
          {quote ? (
            <Figure value={Math.abs(total)} quick />
          ) : (
            // Only the server's total, tax and all, is ever written here.
            <span className="text-[17px] font-medium tracking-normal text-[#555860]">{quoteError && !quoting ? "–" : t("Menghitung…", "Calculating…")}</span>
          )}
        </span>
      </div>

      {changed}
      {submitError ? (
        <p role="alert" className="gm-notice mt-2.5" data-tone={/gratis (baru saja habis|sudah tidak berlaku)|just sold out|no longer applies|^Total pesananmu berubah|^Your total changed/i.test(submitError) ? "warn" : "bad"}>
          {submitError}
        </p>
      ) : quoteError ? (
        <div role="alert" className="gm-notice mt-2.5" data-tone="bad">
          <span className="min-w-0 flex-1">{quoteError}</span>
          <button type="button" onClick={onRetryQuote}>
            {t("Coba lagi", "Retry")}
          </button>
        </div>
      ) : null}

      <button
        type="button"
        onClick={handlePrimaryClick}
        disabled={busy || quoting || !quote}
        aria-disabled={needsTable || undefined}
        data-wait={needsTable}
        className="gm-cta gm-press mt-2.5"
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
        missing={needsTable ? t("Isi nomor meja dulu ya", "Please enter your table number") : null}
        className={`-mb-px ${tableInvalid ? "!font-semibold !text-[color:var(--bad)]" : "font-medium"}`}
      />
    </>
  );

  return (
    <>
      <GuestSheet
        open={open}
        onClose={onClose}
        busy={busy}
        title={t("Pesanan kamu", "Your order")}
        closeLabel={t("Kembali ke menu", "Back to menu")}
        footer={footer}
        raised={!empty}
      >
        {empty ? (
          <div className="flex flex-1 flex-col items-center justify-center px-5 pb-16 text-center">
            <p className="text-[24px] font-bold leading-[30px] tracking-[-0.025em]">
              {t("Pesananmu masih kosong", "Your order is empty")}
            </p>
            <p className="mt-2 max-w-[17rem] text-[15px] font-medium leading-[21px] text-[#555860]">
              {t(
                "Kembali ke menu untuk memilih makanan atau minuman.",
                "Go back to the menu to pick food or drinks."
              )}
            </p>
          </div>
        ) : (
          <>
            <ul className="mx-5 border-t border-[#e6e7eb]">
              {cart.map((l) => {
                const unit = linePrice(l);
                const editLabel =
                  isQuickAdd(l.item) && !l.notes ? t("Tambah catatan", "Add note") : t("Ubah", "Edit");
                return (
                  <li key={l.uid} className="gm-line">
                    <button
                      type="button"
                      onClick={() => onEditLine(l)}
                      aria-label={`${editLabel}: ${displayName(l.item, l.variant)}, ${formatRupiah(unit * l.qty)}`}
                      className="grid min-h-[92px] w-full grid-cols-[72px_1fr] items-start gap-x-[14px] py-[7px] text-left"
                    >
                      <DishPhoto name={l.item.name} size={78} className="h-[78px] w-[72px] rounded-[14px]" />
                      <span className="block min-w-0 pt-px">
                        <b className="flex justify-between gap-3 text-[16px] font-[650] leading-[20px] tracking-[-0.01em]">
                          <span className="min-w-0 break-words">{displayName(l.item, l.variant)}</span>
                          <span className="shrink-0">{formatRupiah(unit * l.qty)}</span>
                        </b>
                        {/* Clear of the stepper that sits in the corner. */}
                        <span className="mt-[3px] block space-y-[3px] pr-[122px] text-[13.5px] font-medium leading-[17px] text-[#555860]">
                          {l.modifiers.length > 0 && (
                            <span className="block">{l.modifiers.map((m) => m.name).join(", ")}</span>
                          )}
                          {l.notes && (
                            <span className="flex items-start gap-1">
                              <IconNote className="mt-[1px] h-3.5 w-3.5 shrink-0" />
                              <span className="min-w-0 break-words">{l.notes}</span>
                            </span>
                          )}
                          <span className="block">
                            {l.qty > 1 && (
                              <span className={isQuickAdd(l.item) && !l.notes ? "mb-[3px] block" : ""}>
                                {formatRupiah(unit)}
                                {isQuickAdd(l.item) && !l.notes ? "" : " · "}
                              </span>
                            )}
                            <span className="font-[680] text-[color:var(--accent)]">{editLabel}</span>
                          </span>
                        </span>
                      </span>
                    </button>
                    <div className="absolute bottom-[7px] right-0">
                      <div className="gm-step">
                        <button
                          type="button"
                          onClick={() => onChangeQty(l.uid, -1)}
                          aria-label={
                            l.qty === 1
                              ? t(`Kurangi ${l.item.name} (hapus)`, `Decrease ${l.item.name} (remove)`)
                              : t(`Kurangi ${l.item.name}`, `Decrease ${l.item.name}`)
                          }
                          className="gm-press"
                        >
                          {l.qty === 1 ? <IconTrash className="h-5 w-5" /> : <IconMinus className="h-5 w-5" />}
                        </button>
                        <span>
                          <span key={l.qty} className="gm-tick">
                            {l.qty}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => onChangeQty(l.uid, 1)}
                          disabled={l.qty >= 99}
                          aria-label={t(`Tambah ${l.item.name}`, `Increase ${l.item.name}`)}
                          className="gm-press"
                        >
                          <IconPlus className="h-5 w-5" />
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
              {(priced?.bonus ?? []).map((b, i) => (
                <li key={`b${i}`} className="gm-line grid grid-cols-[72px_1fr] items-start gap-x-[14px] py-[7px]">
                  <DishPhoto name={b.name} size={78} className="h-[78px] w-[72px] rounded-[14px]" />
                  <span className="block min-w-0 pt-px">
                    <b className="flex justify-between gap-3 text-[16px] font-[650] leading-[20px] tracking-[-0.01em]">
                      <span className="min-w-0 break-words">
                        {Number(b.quantity) > 1 ? `${formatQty(b.quantity, lang)}× ` : ""}
                        {b.size ? `${b.name} · ${b.size}` : b.name}
                      </span>
                      <span className="shrink-0">{formatRupiah(Number(b.unit_price) * Number(b.quantity))}</span>
                    </b>
                    <span className="mt-[3px] block text-[13.5px] font-[620] leading-[17px] text-[color:var(--good)]">
                      {t("Gratis", "Free")} · {b.promo_name}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            {(priced?.bonus_out ?? []).length > 0 && (
              <p role="status" className="gm-notice mx-5 mt-2" data-tone="warn">
                {freeOutText(priced!.bonus_out!.map((b) => b.name), isEn)}. {t("Harga pesananmu tetap sama.", "The price of your order stays the same.")}
              </p>
            )}
            {!busy && (
              <div className="mx-5 flex items-center justify-between">
                <button type="button" onClick={onClose} className="gm-link">
                  <IconPlus className="h-4 w-4" />
                  {t("Tambah menu lain", "Add something else")}
                </button>
                <span className="gm-aside">
                  {count} {isEn ? (count === 1 ? "item" : "items") : "item"}
                </span>
              </div>
            )}

            {/* Sits at the foot of the page while the order is short. */}
            <div className="mt-auto border-t border-[#d9dbe0] px-5 pt-2.5">
              {adding ? (
                <p className="rounded-2xl bg-[#f5f6f8] px-4 py-3 text-[14.5px] font-medium text-[#555860]">
                  {isEn
                    ? `Adding to order${adding.orderNo ? ` #${adding.orderNo}` : ""}${adding.table ? ` · ${tableName(adding.table, true)}` : ""}.`
                    : `Ditambahkan ke pesanan${adding.orderNo ? ` #${adding.orderNo}` : ""}${adding.table ? ` · ${tableName(adding.table, false)}` : ""}.`}
                </p>
              ) : (
                <>
                  <div className="gm-seg" role="group" aria-label={t("Makan di mana", "Dining option")}>
                    <SlideIndicator className="gm-seg-thumb absolute left-0 top-0" watch={orderType} />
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
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="mt-2 grid grid-cols-2 gap-2.5">
                    {orderType === "dine_in" && (
                      // Owner decision 2 Dec: required fields turn red only after a blocked submit tap.
                      <button
                        ref={tableRef}
                        type="button"
                        onClick={() => setPad(true)}
                        data-empty={!table.trim()}
                        data-bad={tableInvalid}
                        aria-label={
                          table.trim()
                            ? t(`Nomor meja: ${table}`, `Table number: ${table}`)
                            : t("Nomor meja, wajib", "Table number, required")
                        }
                        className="gm-field truncate"
                      >
                        {table.trim() ? tableName(table.trim(), isEn) : t("Nomor meja", "Table number")}
                      </button>
                    )}
                    <input
                      value={name}
                      onChange={(e) => onName(e.target.value.slice(0, 60))}
                      enterKeyHint="next"
                      autoComplete="given-name"
                      className={`gm-field ${orderType === "dine_in" ? "" : "col-span-2"}`}
                      placeholder={t("Nama (opsional)", "Name (optional)")}
                      aria-label={t("Nama", "Name")}
                    />
                  </div>
                  {priced?.joins && orderType === "dine_in" && table.trim() && (
                    <p role="status" className="mt-2 rounded-2xl bg-[#f5f6f8] px-4 py-3 text-[14.5px] font-medium text-[#555860]">
                      {t(
                        `Ditambahkan ke tagihan ${tableName(table.trim(), false)} yang masih terbuka.`,
                        `Added to the open bill of ${tableName(table.trim(), true)}.`
                      )}
                    </p>
                  )}
                </>
              )}

              <label className="gm-field-tall mt-2">
                <span>{t("Pesan untuk dapur (opsional)", "Note for kitchen (optional)")}</span>
                <input
                  value={note}
                  onChange={(e) => onNote(e.target.value.slice(0, 200))}
                  enterKeyHint="done"
                  placeholder={t("mis. jangan pedas, alergi kacang", "e.g. not spicy, nut allergy")}
                  aria-label={t("Pesan untuk dapur", "Note for kitchen")}
                />
              </label>

              <p className="mt-3 text-[13.5px] font-medium leading-[18px] text-[#555860]">
                {adding || orderType === "dine_in"
                  ? t(
                      "Belum dibayar. Kasir mengonfirmasi pesananmu lalu mengirimnya ke dapur/bar, dan notanya diantar ke meja. Bayar di kasir sebelum pulang.",
                      "Not paid yet. Staff confirm your order, send it to the bar/kitchen and bring a bill to the table. Pay at the counter before leaving."
                    )
                  : t(
                      "Belum dibayar. Setelah kirim, sebutkan nomor pesanan di kasir dan bayar di sana. Pesanan dibuat setelah dibayar.",
                      "Not paid yet. After sending, give your order number at the counter and pay there. It is made once paid."
                    )}
              </p>

              <div className="h-4" />
            </div>
          </>
        )}
      </GuestSheet>
      <TablePad
        open={pad && open}
        value={table}
        onDone={(v) => {
          onTable(v);
          setPad(false);
        }}
        onClose={() => setPad(false)}
      />
    </>
  );
}
