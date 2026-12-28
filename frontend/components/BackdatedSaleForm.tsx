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

import { useEffect, useMemo, useState } from "react";
import { Select } from "@/components/Select";
import { DateRangePicker } from "@/components/DateRangePicker";
import { already } from "@/lib/api";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { FormHint, missingText } from "@/components/FormHint";
import { DecimalInput, DecimalNote } from "@/components/DecimalInput";
import { isDoubtful, isUnclear } from "@/lib/decimal";
import { cafeDay, fromCafeTime, useCafeClock } from "@/lib/cafe-clock";
import { formatRupiah } from "@/lib/format";
import { todayIso } from "@/lib/photo";
import { useLang } from "@/lib/i18n";
import { useSaveErrorText } from "@/components/SaveError";
import type { InventoryItem, OrderRow, StaffMember } from "@/lib/types";
import { EmptyState, Plate, Sheet, Skeleton } from "@/components/ui";
import { HelpTip } from "@/components/HelpTip";
import { IconBox, IconClose, IconPlus } from "@/components/icons";

type Draft = { itemId: string; quantity: string };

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
  const [staffId, setStaffId] = useState("");
  const [method, setMethod] = useState<"cash" | "qris" | "transfer">("cash");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<Draft[]>([{ itemId: "", quantity: "1" }]);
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
  const catalogue = (items.data ?? []).filter((i) => Number(i.sell_price) > 0);

  const estimate = useMemo(
    () =>
      lines.reduce((sum, l) => {
        const item = catalogue.find((i) => i.id === l.itemId);
        return sum + (item ? Number(item.sell_price) * (Number(l.quantity) || 0) : 0);
      }, 0),
    [lines, catalogue]
  );

  // The real total: tax, and the promo of the hour written on the slip. Until it
  // is there (or a server that cannot say yet) the menu prices added up stand in.
  const priceKey = JSON.stringify([when, lines.filter((l) => l.itemId && Number(l.quantity) > 0).map((l) => [l.itemId, String(Number(l.quantity))])]);
  const [priced, setPriced] = useState<{ key: string; total: string; promo_total: string } | null>(null);
  useEffect(() => {
    const [at, rows] = JSON.parse(priceKey) as [string, [string, string][]];
    if (!open || !at || rows.length === 0) return;
    let gone = false;
    const h = window.setTimeout(() => {
      mutate<{ total?: string; promo_total: string }>("/api/backdated-sales/quote", {
        sold_at: fromCafeTime(at).toISOString(),
        lines: rows.map(([item_id, quantity]) => ({ item_id, quantity })),
      })
        .then((q) => !gone && q.total !== undefined && setPriced({ key: priceKey, total: q.total, promo_total: q.promo_total }))
        .catch(() => undefined);
    }, 250);
    return () => {
      gone = true;
      window.clearTimeout(h);
    };
  }, [open, priceKey, mutate]);
  const real = priced?.key === priceKey ? priced : null;

  const timeValid = /^([01]\d|2[0-3]):[0-5]\d$/.test(timeText);
  const hasLine = lines.some((l) => l.itemId && Number(l.quantity) > 0);
  const unitOf = (l: Draft) => catalogue.find((i) => i.id === l.itemId)?.unit ?? "";
  const doubtful = lines.some((l) => isDoubtful(l.quantity, unitOf(l)));
  const unclear = doubtful || lines.some((l) => isUnclear(l.quantity));
  const ready = when !== "" && timeValid && staffId !== "" && hasLine && !unclear;
  const notFilled = missingText(
    t("Isi", "Enter"),
    [
      (when === "" || !timeValid) && t("tanggal dan jam", "date and time"),
      staffId === "" && t("kasir", "cashier"),
      !hasLine && !unclear && t("minimal satu barang", "at least one item"),
      unclear && !doubtful && t("jumlah barang", "item quantity"),
    ],
    lang
  );
  const missing = notFilled || (doubtful ? t("Perjelas dulu jumlah barang", "Make the item quantity clear first") : null);

  function reset() {
    setWhen(defaultWhen());
    setTimeText(defaultWhen().slice(11, 16));
    setNote("");
    setLines([{ itemId: "", quantity: "1" }]);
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
      const row = await mutate<OrderRow>("/api/backdated-sales", {
        sold_at: fromCafeTime(when).toISOString(),
        staff_id: staffId,
        payment_method: method,
        note: note.trim() || null,
        lines: lines
          .filter((l) => l.itemId && Number(l.quantity) > 0)
          .map((l) => ({ item_id: l.itemId, quantity: String(Number(l.quantity)) })),
      });
      setDone(already(row) ? null : `#${row.number} · ${formatRupiah(row.total, lang)} ${t("tercatat", "recorded")}`);
      setOpen(false);
      reset();
      onRecorded?.();
    } catch (e) {
      setError(errorText(e));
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
          setStaffId(staffId || active[0]?.id || "");
          setOpen(true);
        }}
        className="btn-quiet mt-3.5 px-3.5 py-2 text-sm"
      >
        <IconPlus className="h-4 w-4" /> {t("Catat nota", "Add slip")}
      </button>

      {done && <p className="notice notice-good mt-3">{done}</p>}

      <Sheet
        open={open}
        dirty={!busy && (note.trim() !== "" || lines.some((l) => l.itemId !== "" || l.quantity !== "1"))}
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
                      ? Number(real.promo_total) > 0
                        ? t(`(sudah dipotong promo ${formatRupiah(real.promo_total, lang)})`, `(promo ${formatRupiah(real.promo_total, lang)} taken off)`)
                        : ""
                      : `(${t("belum termasuk pajak dan promo", "before tax and promos")})`}
                  </span>
                </span>
                <span className="text-base font-semibold tabular-nums">{formatRupiah(real?.total ?? estimate, lang)}</span>
              </div>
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
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {t("Kasir yang melayani", "Cashier on duty")}
                </span>
                <Select
                  variant="field"
                  allowEmpty={false}
                  ariaLabel={t("Kasir yang melayani", "Cashier on duty")}
                  options={active.map((s) => ({ value: s.id, label: s.name }))}
                  value={staffId}
                  onChange={setStaffId}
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
                        label: `${item.name} · ${formatRupiah(item.sell_price, lang)}`,
                      }))}
                      value={line.itemId}
                      onChange={(value) =>
                        setLines(lines.map((l, j) => (j === i ? { ...l, itemId: value } : l)))
                      }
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
                </div>
              ))}
              <button
                type="button"
                onClick={() => setLines([...lines, { itemId: "", quantity: "1" }])}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg py-1 text-[13px] font-semibold text-[color:var(--accent)] hover:underline xl:min-h-0"
              >
                <IconPlus className="h-3.5 w-3.5" /> {t("Tambah barang", "Add item")}
              </button>
            </div>

            <div>
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">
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
                    onClick={() => setMethod(m.value)}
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
                onChange={(e) => setNote(e.target.value.slice(0, 200))}
                placeholder={t("cth. tablet mati, nota no. 12", "e.g. tablet battery died, slip #12")}
              />
            </label>

          </div>
        )}
      </Sheet>
    </Plate>
  );
}
