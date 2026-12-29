"use client";

/** M15-T10 — entering a sale that happened on paper.
 *
 * The offline queue (M14) covers a lost connection. It does not cover a lost
 * device: one tablet is one point of failure, and when it dies mid-service the
 * staff keep selling on paper. Those slips still have to reach the books at the
 * time they actually happened, or the day's takings, the shift reconciliation
 * and the stock are all wrong by however many cups were poured.
 *
 * Owner-only, because choosing a sale's timestamp is exactly the power that
 * would let someone move takings between days.
 */

import { useCallback, useEffect, useState } from "react";
import { Select } from "@/components/Select";
import { DateRangePicker } from "@/components/DateRangePicker";
import { already, api, ApiError, getOwnerToken } from "@/lib/api";
import { hasSizeChoice, selectedModifiers, toggleModifier, unitPrice, type Product, type Selection } from "@/lib/choices";
import { isDemo } from "@/lib/demo";
import { blankSlip, cashierOf, slipBegun, type PayMethod as Method, type Slip } from "@/lib/paper-slip";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { FormHint, missingText } from "@/components/FormHint";
import { DecimalInput, DecimalNote } from "@/components/DecimalInput";
import { isDoubtful, isUnclear } from "@/lib/decimal";
import { cafeDay, fromCafeTime, useCafeClock } from "@/lib/cafe-clock";
import { formatQty, formatRupiah } from "@/lib/format";
import { todayIso } from "@/lib/photo";
import { useLang } from "@/lib/i18n";
import { useSaveErrorText } from "@/components/SaveError";
import type { InventoryItem, OrderRow, StaffMember } from "@/lib/types";
import { EmptyState, Plate, Sheet, Skeleton } from "@/components/ui";
import { HelpTip } from "@/components/HelpTip";
import { IconBox, IconClose, IconPlus } from "@/components/icons";

type Draft = { itemId: string; quantity: string; variantId: string | null; chosen: Selection["chosen"] };
const EMPTY: Draft = { itemId: "", quantity: "1", variantId: null, chosen: {} };

/** What can be chosen for each dish, read once when it is picked. A dish without
 *  sizes or extras, and a server that does not know this yet, has nothing. */
type Choices = Pick<Product, "variants" | "modifier_groups">;
const NONE: Choices = { variants: [], modifier_groups: [] };

const METHODS_ID = [
  { value: "cash", label: "Tunai" },
  { value: "qris", label: "QRIS" },
  { value: "transfer", label: "Transfer" },
] as const;
const METHODS_EN = [
  { value: "cash", label: "Cash" },
  { value: "qris", label: "QRIS" },
  { value: "transfer", label: "Bank transfer" },
] as const;

/** What the server says of a slip before it is saved. An older one knows only the totals. */
type Quote = {
  total?: string;
  promo_total: string;
  taken_off?: string;
  free?: { name: string; size: string | null; quantity: string; promo: string }[];
  drawer?: "open" | "closed" | null;
};

/** Yesterday at 19:00, on the café's clock. */
const defaultWhen = () => `${cafeDay(new Date(Date.now() - 86_400_000))}T19:00`;

export function BackdatedSaleForm({ onRecorded }: { onRecorded?: () => void }) {
  const { lang, isEn, t } = useLang();
  const errorText = useSaveErrorText();
  const methods = isEn ? METHODS_EN : METHODS_ID;
  const items = useOwnerData<InventoryItem[]>("/api/items");
  const staff = useOwnerData<StaffMember[]>("/auth/staff");
  const mutate = useOwnerMutation();

  const [open, setOpen] = useState(false);
  const [when, setWhen] = useState(defaultWhen);
  const [timeText, setTimeText] = useState(() => defaultWhen().slice(11, 16));
  // Who served and how it was paid are never chosen beforehand.
  const [slip, setSlip] = useState(blankSlip);
  const { method, note } = slip;
  const fill = (part: Partial<Slip>) => setSlip((s) => ({ ...s, ...part }));
  const [lines, setLines] = useState<Draft[]>([EMPTY]);
  const [choices, setChoices] = useState<Record<string, Choices | "loading" | "failed">>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  // The café's clock is known a moment after the page opens.
  const clock = useCafeClock();
  useEffect(() => {
    setWhen(defaultWhen());
    setTimeText(defaultWhen().slice(11, 16));
  }, [clock]);

  const active = (staff.data ?? []).filter((s) => s.is_active);
  const staffId = cashierOf(slip.staffId, active);
  const catalogue = (items.data ?? []).filter((i) => Number(i.sell_price) > 0);

  const readChoices = useCallback((itemId: string) => {
    if (!itemId || isDemo()) return;
    setChoices((all) => ({ ...all, [itemId]: "loading" }));
    api<Choices>(`/api/backdated-sales/choices/${itemId}`, { token: getOwnerToken() })
      .then((c) => setChoices((all) => ({ ...all, [itemId]: c })))
      // An older server has no such page: the dish is then sold as it always was.
      .catch((e) => setChoices((all) => ({ ...all, [itemId]: e instanceof ApiError && e.status === 404 ? NONE : "failed" })));
  }, []);

  /** The dish of a line with what can be chosen for it. */
  const productOf = (l: Draft): Product | null => {
    const item = catalogue.find((i) => i.id === l.itemId);
    if (!item) return null;
    const known = choices[l.itemId];
    return { id: item.id, name: item.name, sell_price: item.sell_price, ...(typeof known === "object" ? known : NONE) };
  };
  /** The chosen size, as long as it is still on the menu. */
  const sizeOf = (l: Draft) => (productOf(l)?.variants.some((v) => v.id === l.variantId) ? l.variantId : null);
  const chosenOf = (l: Draft): Selection => ({ variantId: sizeOf(l), chosen: l.chosen, qty: 1, notes: "" });
  const eachOf = (l: Draft) => {
    const p = productOf(l);
    return p ? unitPrice(p, chosenOf(l)) : 0;
  };
  /** Nobody chose the size yet, or it is not known whether there is one to choose. */
  const sizeOpen = (l: Draft) => {
    const p = productOf(l);
    return p !== null && hasSizeChoice(p) && !sizeOf(l);
  };
  const unread = (l: Draft) => l.itemId !== "" && typeof choices[l.itemId] === "string";

  // A size nobody chose yet has no price: the standard one would look like an answer.
  const estimate = lines.reduce((sum, l) => sum + (sizeOpen(l) ? 0 : eachOf(l) * (Number(l.quantity) || 0)), 0);
  const settled = !lines.some((l) => sizeOpen(l) || unread(l));
  /** A line as the server books it. */
  const sent = (l: Draft) => {
    const p = productOf(l);
    const extras = p ? selectedModifiers(p, chosenOf(l)).map((m) => m.id) : [];
    return {
      item_id: l.itemId,
      ...(sizeOf(l) ? { variant_id: sizeOf(l) } : {}),
      ...(extras.length ? { modifier_ids: extras } : {}),
      quantity: String(Number(l.quantity)),
    };
  };

  // The real total: tax, and the promo of the hour written on the slip. Until it
  // is there (or a server that cannot say yet) the menu prices added up stand in.
  const priceKey = JSON.stringify([when, settled ? lines.filter((l) => l.itemId && Number(l.quantity) > 0).map(sent) : []]);
  // Who served and how it was paid say whose drawer the cash is in, not what it costs.
  const askKey = JSON.stringify([priceKey, staffId, method]);
  const [priced, setPriced] = useState<(Quote & { key: string; asked: string; total: string }) | null>(null);
  const [asked, setAsked] = useState(0); // the same slip is priced again after the server refused it
  useEffect(() => {
    const [key, who, how] = JSON.parse(askKey) as [string, string, Method | null];
    const [at, rows] = JSON.parse(key) as [string, ReturnType<typeof sent>[]];
    if (!open || !at || rows.length === 0) return;
    let gone = false;
    const h = window.setTimeout(() => {
      mutate<Quote>("/api/backdated-sales/quote", {
        sold_at: fromCafeTime(at).toISOString(),
        lines: rows,
        ...(who && how ? { staff_id: who, payment_method: how } : {}),
      })
        .then((q) => !gone && q.total !== undefined && setPriced({ ...q, key, asked: askKey, total: q.total }))
        .catch(() => undefined);
    }, 250);
    return () => {
      gone = true;
      window.clearTimeout(h);
    };
  }, [open, askKey, mutate, asked]);
  const real = priced?.key === priceKey ? priced : null;
  const drawer = priced?.asked === askKey ? priced.drawer : null;
  const cashier = active.find((s) => s.id === staffId)?.name ?? "";
  const counted = t(
    `Shift ${cashier} waktu itu sudah ditutup, jadi hitungan kasnya tetap dan uang nota ini tidak ikut di situ.`,
    `${cashier}'s shift at that time is already closed, so its cash count stays as it is, without the money of this slip.`
  );

  const timeValid = /^([01]\d|2[0-3]):[0-5]\d$/.test(timeText);
  const hasLine = lines.some((l) => l.itemId && Number(l.quantity) > 0);
  const unitOf = (l: Draft) => catalogue.find((i) => i.id === l.itemId)?.unit ?? "";
  const doubtful = lines.some((l) => isDoubtful(l.quantity, unitOf(l)));
  const unclear = doubtful || lines.some((l) => isUnclear(l.quantity));
  const noSize = lines.some(sizeOpen);
  const ready = when !== "" && timeValid && staffId !== "" && hasLine && !unclear && settled && method !== null;
  const notFilled = missingText(
    t("Isi", "Enter"),
    [
      (when === "" || !timeValid) && t("tanggal dan jam", "date and time"),
      staffId === "" && t("kasir", "cashier"),
      !hasLine && !unclear && t("minimal satu barang", "at least one item"),
      noSize && t("ukuran", "size"),
      unclear && !doubtful && t("jumlah barang", "item quantity"),
      method === null && t("cara bayar", "how it was paid"),
    ],
    lang
  );
  const missing = notFilled || (doubtful
    ? t("Perjelas dulu jumlah barang", "Make the item quantity clear first")
    : settled
      ? null
      : t("Ukuran dan tambahannya belum terbaca", "The sizes and extras are not loaded yet"));

  function reset() {
    setWhen(defaultWhen());
    setTimeText(defaultWhen().slice(11, 16));
    setSlip(blankSlip());
    setLines([EMPTY]);
    setChoices({});
    setSubmitted(false);
    setError(null);
  }

  async function save() {
    if (!ready) {
      setSubmitted(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const row = await mutate<OrderRow & Pick<Quote, "drawer">>("/api/backdated-sales", {
        sold_at: fromCafeTime(when).toISOString(),
        staff_id: staffId,
        payment_method: method,
        note: note.trim() || null,
        lines: lines
          .filter((l) => l.itemId && Number(l.quantity) > 0)
          .map(sent),
        ...(real ? { shown_total: real.total } : {}),
      });
      setDone(
        already(row)
          ? null
          : `#${row.number} · ${formatRupiah(row.total, lang)} ${t("tercatat", "recorded")}${row.drawer === "closed" ? `. ${counted}` : ""}`
      );
      setOpen(false);
      reset();
      onRecorded?.();
    } catch (e) {
      setError(errorText(e));
      if (e instanceof ApiError && e.status === 409) {
        // The menu is not what this form read: a size that is gone goes, a new price shows.
        new Set(lines.map((l) => l.itemId)).forEach(readChoices);
        setPriced(null);
        setAsked((n) => n + 1);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Plate className="p-4 md:p-5">
      <h2 className="section-title flex items-center gap-1.5 leading-snug [text-wrap:balance]">
        {t("Catat penjualan dari nota kertas", "Record sale from paper slip")}
        <HelpTip title={t("Kalau tablet mati", "When the tablet goes offline")}>
          {t(
            "Kalau kasir sempat jualan pakai kertas — tablet mati, layar pecah, atau internet putus lama — catat tiap nota di sini dengan tanggal dan jamnya yang asli. Stok, pembukuan dan poin ikut bergerak persis seperti kalau dulu dicatat di kasir, dan barisnya ditandai “dari nota kertas” supaya kelihatan bedanya di daftar transaksi.",
            "If staff had to ring up orders on paper during a tablet outage, record each slip here with its original date and time. Stock, ledger, and loyalty points update just like a live POS sale, marked 'from paper slip' in transaction history."
          )}
        </HelpTip>
      </h2>
      <p className="ink-soft mt-1 text-sm">
        {t(
          "Untuk penjualan yang sempat dicatat di kertas. Masuk ke pembukuan dengan tanggal dan jam aslinya, dan ditandai ",
          "For sales written on paper. Posted to the books with their original timestamp and labeled "
        )}
        <span className="font-medium text-[color:var(--ink)]">{t("dari nota kertas", "from paper slip")}</span>
        {t(" di daftar transaksi.", " in transaction history.")}
      </p>
      <button
        onClick={() => {
          reset();
          setDone(null);
          setOpen(true);
        }}
        className="btn-quiet mt-3.5 px-3.5 py-2 text-sm"
      >
        <IconPlus className="h-4 w-4" /> {t("Catat nota", "Add slip")}
      </button>

      {done && <p className="notice notice-good mt-3">{done}</p>}

      <Sheet
        open={open}
        dirty={!busy && (slipBegun(slip) || lines.some((l) => l.itemId !== "" || l.quantity !== "1"))}
        onClose={() => !busy && setOpen(false)}
        title={t("Penjualan dari nota kertas", "Sale from paper slip")}
        footer={
          !items.loading && !staff.loading && catalogue.length > 0 && active.length > 0 ? (
            <div className="space-y-2.5">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="ink-soft">
                  {real ? "Total" : t("Perkiraan total", "Estimated total")}{" "}
                  <span className="ink-faint text-xs">
                    {real
                      ? real.taken_off === undefined
                        ? Number(real.promo_total) > 0
                          ? t("(promo sudah dihitung)", "(promos included)")
                          : ""
                        : Number(real.taken_off) > 0
                          ? t(`(sudah dipotong promo ${formatRupiah(real.taken_off, lang)})`, `(promo ${formatRupiah(real.taken_off, lang)} taken off)`)
                          : ""
                      : lines.some(sizeOpen)
                        ? t("(tanpa barang yang belum dipilih ukurannya)", "(without items that still need a size)")
                        : `(${t("belum termasuk pajak dan promo", "before tax and promos")})`}
                  </span>
                </span>
                <span className="text-base font-semibold tabular-nums">{formatRupiah(real?.total ?? estimate, lang)}</span>
              </div>
              {(real?.free ?? []).map((f) => (
                <p key={`${f.promo}-${f.name}-${f.size}`} className="ink-soft text-[13px] leading-snug">
                  {t("Ikut dicatat gratis", "Also recorded, for free")}: {formatQty(Number(f.quantity), lang)}× {f.name}
                  {f.size ? ` · ${f.size}` : ""}, {t("dari promo", "from the promo")} {f.promo}
                </p>
              ))}
              {drawer && (
                <p className="ink-soft text-[13px] leading-snug">
                  {drawer === "closed"
                    ? counted
                    : t(
                        `Uangnya ikut dihitung di kas laci ${cashier}, shiftnya masih buka.`,
                        `The money is counted in ${cashier}'s drawer, whose shift is still open.`
                      )}
                </p>
              )}
              {error && (
                <p className="notice notice-bad" role="alert">
                  {error}
                </p>
              )}
              <button
                onClick={save}
                disabled={busy}
                data-incomplete={!ready ? "true" : undefined}
                className="btn-accent w-full py-3.5"
              >
                {busy ? t("Menyimpan…", "Saving…") : t("Catat penjualan ini", "Record this sale")}
              </button>
              <FormHint
                missing={missing}
                className={submitted && missing ? "!text-[color:var(--bad)] font-medium" : ""}
              />
            </div>
          ) : undefined
        }
      >
        {items.loading || staff.loading ? (
          <Skeleton className="h-64" />
        ) : catalogue.length === 0 || active.length === 0 ? (
          <EmptyState icon={<IconBox className="h-5 w-5" />} title={t("Belum bisa mencatat", "Cannot record yet")}>
            {t(
              "Perlu minimal satu barang di Stok dan satu staf aktif di Pengaturan.",
              "Add at least one sellable item in Inventory and one active staff member in Settings."
            )}
          </EmptyState>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-[1fr_6rem] gap-3">
              <div>
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {t("Tanggal asli", "Original date")}
                </span>
                <DateRangePicker
                  single
                  variant="field"
                  since={when.slice(0, 10)}
                  until={when.slice(0, 10)}
                  max={todayIso()}
                  clearable={false}
                  onChange={(day) => day && setWhen(`${day}T${when.slice(11, 16)}`)}
                  className="w-full"
                />
              </div>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jam", "Time")}</span>
                <input
                  className="field text-center tabular-nums"
                  inputMode="numeric"
                  placeholder="19:00"
                  aria-invalid={(timeText.length === 5 && !timeValid) || (submitted && !timeValid) ? true : undefined}
                  value={timeText}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/\D/g, "").slice(0, 4);
                    const text = digits.length > 2 ? `${digits.slice(0, 2)}:${digits.slice(2)}` : digits;
                    setTimeText(text);
                    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) setWhen(`${when.slice(0, 10)}T${text}`);
                  }}
                />
              </label>
            </div>
            <div>
              <label className="block">
                <span
                  className={`mb-1.5 block text-[13px] font-medium ${submitted && staffId === "" ? "text-[color:var(--bad)]" : "ink-soft"}`}
                >
                  {t("Kasir yang melayani", "Cashier on duty")}
                </span>
                <Select
                  variant="field"
                  allowEmpty={active.length > 1}
                  placeholder={t("— pilih kasir —", "— select cashier —")}
                  className={submitted && staffId === "" ? "!border-[color:var(--bad)]" : ""}
                  ariaLabel={t("Kasir yang melayani", "Cashier on duty")}
                  options={active.map((s) => ({ value: s.id, label: s.name }))}
                  value={staffId}
                  onChange={(id) => fill({ staffId: id })}
                />
              </label>
            </div>

            <div className="space-y-2">
              <span className="ink-soft block text-[13px] font-medium">{t("Barang", "Items")}</span>
              {lines.map((line, i) => (
                <div key={i}>
                  <div className="flex gap-2">
                    <Select
                      variant="field"
                      className={`flex-1 ${submitted && !hasLine && !unclear && i === 0 ? "!border-[color:var(--bad)]" : ""}`}
                      placeholder={t("— pilih barang —", "— select item —")}
                      ariaLabel={t("Barang", "Item")}
                      options={catalogue.map((item) => ({
                        value: item.id,
                        // Once its sizes are on the screen, one price beside the name says the wrong thing.
                        label:
                          item.id === line.itemId && hasSizeChoice(productOf(line)!)
                            ? item.name
                            : `${item.name} · ${formatRupiah(item.sell_price, lang)}`,
                      }))}
                      value={line.itemId}
                      onChange={(value) => {
                        if (value === line.itemId) return;
                        setLines(lines.map((l, j) => (j === i ? { ...EMPTY, itemId: value, quantity: l.quantity } : l)));
                        if (typeof choices[value] !== "object") readChoices(value);
                      }}
                    />
                    <DecimalInput
                      className="field w-16 shrink-0 px-2 text-center"
                      note={false}
                      unit={unitOf(line)}
                      aria-label={t("Jumlah", "Quantity")}
                      value={line.quantity}
                      onValue={(v) => setLines(lines.map((l, j) => (j === i ? { ...l, quantity: v } : l)))}
                    />
                    {lines.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setLines(lines.filter((_, j) => j !== i))}
                        className="icon-btn h-11 w-11 shrink-0 hover:text-[color:var(--bad)]"
                        aria-label={t("Hapus baris", "Remove line")}
                        title={t("Hapus baris", "Remove line")}
                      >
                        <IconClose className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                  <DecimalNote value={line.quantity} unit={unitOf(line)} className="text-right" />
                  <LineChoices
                    product={productOf(line)}
                    state={choices[line.itemId]}
                    selection={chosenOf(line)}
                    quantity={Number(line.quantity) || 0}
                    noSize={submitted && sizeOpen(line)}
                    onRetry={() => readChoices(line.itemId)}
                    onSelection={(sel) => setLines(lines.map((l, j) => (j === i ? { ...l, variantId: sel.variantId, chosen: sel.chosen } : l)))}
                  />
                </div>
              ))}
              <button
                type="button"
                onClick={() => setLines([...lines, EMPTY])}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg py-1 text-[13px] font-semibold text-[color:var(--accent)] hover:underline xl:min-h-0"
              >
                <IconPlus className="h-3.5 w-3.5" /> {t("Tambah barang", "Add item")}
              </button>
            </div>

            <div>
              <span
                className={`mb-1.5 block text-[13px] font-medium ${submitted && method === null ? "text-[color:var(--bad)]" : "ink-soft"}`}
              >
                {t("Dibayar dengan", "Paid via")}
              </span>
              <div
                className="segmented grid w-full grid-cols-3 gap-[3px]"
                role="group"
                aria-label={t("Dibayar dengan", "Paid via")}
              >
                {methods.map((m) => (
                  <button
                    key={m.value}
                    type="button"
                    onClick={() => fill({ method: m.value })}
                    aria-pressed={method === m.value}
                    className="segmented-item whitespace-nowrap px-2 text-[13px]"
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                {t("Catatan (opsional)", "Note (optional)")}
              </span>
              <input
                className="field"
                value={note}
                onChange={(e) => fill({ note: e.target.value.slice(0, 200) })}
                placeholder={t("cth. tablet mati, nota no. 12", "e.g. tablet battery died, slip #12")}
              />
            </label>

          </div>
        )}
      </Sheet>
    </Plate>
  );
}

/** The size and the extras written on the slip, under the dish they belong to,
 *  and what the line then costs. Nothing at all for a dish without them. */
function LineChoices({
  product,
  state,
  selection,
  quantity,
  noSize,
  onRetry,
  onSelection,
}: {
  product: Product | null;
  state: Choices | "loading" | "failed" | undefined;
  selection: Selection;
  quantity: number;
  noSize: boolean;
  onRetry: () => void;
  onSelection: (sel: Selection) => void;
}) {
  const { lang, t } = useLang();
  if (!product) return null;
  if (state === "failed") {
    return (
      <p className="mt-1.5 text-[13px] text-[color:var(--bad)]" role="alert">
        {t("Ukuran dan tambahannya belum terbaca.", "Its sizes and extras could not be loaded.")}{" "}
        <button type="button" onClick={onRetry} className="min-h-[44px] font-semibold underline xl:min-h-0">
          {t("Coba lagi", "Try again")}
        </button>
      </p>
    );
  }
  const sizes = hasSizeChoice(product);
  if (!sizes && product.modifier_groups.length === 0) return null;
  const each = unitPrice(product, selection);
  const extra = (n: number) => (n === 0 ? "" : ` ${n > 0 ? "+" : "−"} ${formatRupiah(Math.abs(n), lang)}`);
  return (
    <div className="mt-2.5 space-y-2.5 pb-2">
      {sizes && (
        <div role="group" aria-label={t("Ukuran", "Size")}>
          <span className={`mb-1.5 block text-[13px] font-medium ${noSize ? "text-[color:var(--bad)]" : "ink-soft"}`}>
            {t("Ukuran", "Size")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {product.variants.map((v) => (
              <button
                key={v.id}
                type="button"
                className="choice-chip tabular-nums"
                aria-pressed={selection.variantId === v.id}
                onClick={() => onSelection({ ...selection, variantId: v.id })}
              >
                {v.name} {formatRupiah(v.sell_price, lang)}
              </button>
            ))}
          </div>
        </div>
      )}
      {product.modifier_groups.map((g) => (
        <div key={g.id} role="group" aria-label={g.name}>
          <span className="ink-soft mb-1.5 block text-[13px] font-medium">
            {g.name} <span className="ink-faint font-normal">{t("(kalau tertulis)", "(if written)")}</span>
          </span>
          <div className="flex flex-wrap gap-1.5">
            {g.modifiers.map((m) => (
              <button
                key={m.id}
                type="button"
                className="choice-chip tabular-nums"
                aria-pressed={(selection.chosen[g.id] ?? []).includes(m.id)}
                // On paper nothing is asked, so a choice can always be taken off again.
                onClick={() => onSelection(toggleModifier(selection, { ...g, is_required: false, min_select: 0 }, m.id))}
              >
                {m.name}
                {extra(Number(m.price_delta))}
              </button>
            ))}
          </div>
        </div>
      ))}
      <p className="flex items-baseline justify-between gap-3 text-sm">
        <span className="ink-soft tabular-nums">
          {sizes && !selection.variantId
            ? t("Pilih ukurannya dulu", "Choose the size first")
            : quantity !== 1 && quantity > 0
              ? `${formatQty(quantity, lang)} × ${formatRupiah(each, lang)}`
              : t("Harga baris ini", "This line")}
        </span>
        {!(sizes && !selection.variantId) && (
          <span className="font-semibold tabular-nums">{formatRupiah(each * quantity, lang)}</span>
        )}
      </p>
    </div>
  );
}
