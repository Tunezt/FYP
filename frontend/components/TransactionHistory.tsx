"use client";

import { useState } from "react";
import Link from "next/link";
import { useOwnerData } from "@/lib/hooks";
import { dayKey, dayLabel, daySubLabel, groupByDay, isRecentDayLabel, shortDateLabel, timeLabel } from "@/lib/dates";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import { bareTable } from "@/lib/table-name";
import { itemsOn, type CancelledBill, type OrderRow, type OrdersPage, type Receipt } from "@/lib/types";
import { DayGroup, DayList, EmptyState, ErrorState, ItemIcon, ListSkeleton, Skeleton } from "@/components/ui";
import { IconChevronDown, IconReceipt } from "@/components/icons";

/** The business day the money went back, when that is not the day of the sale. */
function refundedLater(order: OrderRow, tz: string | undefined, dayStart: number): string | null {
  if (order.status !== "refunded" || !order.reversed_at) return null;
  const back = dayKey(new Date(order.reversed_at), tz, dayStart);
  return back === dayKey(new Date(order.sold_at), tz, dayStart) ? null : back;
}

function statusChip(order: OrderRow, lang: Lang, later: string | null) {
  if (order.status === "voided") return { text: lang === "en" ? "voided" : "dibatalkan", cls: "pill-bad" };
  if (order.status === "refunded") {
    const on = later ? ` ${shortDateLabel(new Date(`${later}T12:00:00Z`), "UTC", lang)}` : "";
    return { text: `${lang === "en" ? "refunded" : "dikembalikan"}${on}`, cls: "pill-quiet" };
  }
  return null;
}

/** What stood on the bill, line by line. */
function ReceiptLines({ receipt: r, refunded }: { receipt: Receipt; refunded?: boolean }) {
  const { lang, t } = useLang();
  return (
    <>
      {r.lines.map((line, i) => {
        const neg = Number(line.quantity) < 0 || Number(line.line_total) < 0;
        // Before its own discount, the way the receipt works it out.
        const full = Number(line.unit_price) * Number(line.quantity);
        const off = neg ? 0 : full - Number(line.line_total);
        return (
          <li key={`${line.name}-${i}`} className="flex items-center gap-3 py-2">
            <ItemIcon name={line.name} className="h-7 w-7 rounded-lg" />
            <div className="min-w-0 flex-1">
              <p className={`text-sm [overflow-wrap:anywhere] ${neg ? "ink-soft" : ""}`}>
                {neg ? "−" : ""}
                {formatQty(Math.abs(Number(line.quantity)), lang)}× {line.name}
                {line.size ? ` · ${line.size}` : ""}
              </p>
              {line.modifiers.length > 0 && (
                <p className="ink-faint text-xs [overflow-wrap:anywhere]">
                  {line.modifiers.map((m) => m.name).join(", ")}
                </p>
              )}
              {line.notes && <p className="ink-faint text-xs [overflow-wrap:anywhere]">“{line.notes}”</p>}
              {off > 0.5 && (
                <p className="ink-faint text-xs tabular-nums">
                  {t("Diskon", "Discount")} − {formatRupiah(off, lang)}
                </p>
              )}
            </div>
            <span
              className={`shrink-0 text-right text-xs tabular-nums ${
                neg
                  ? `font-medium ${refunded ? "text-[color:var(--ink)]" : "text-[color:var(--bad)]"}`
                  : "ink-soft"
              }`}
            >
              {neg ? `− ${formatRupiah(Math.abs(Number(line.line_total)), lang)}` : formatRupiah(line.line_total, lang)}
              {off > 0.5 && <s className="ink-faint block">{formatRupiah(full, lang)}</s>}
            </span>
          </li>
        );
      })}
    </>
  );
}

/** From the prices to what the guest pays. Nothing when they are the same. */
function ReceiptSums({ receipt: r }: { receipt: Receipt }) {
  const { lang, t } = useLang();
  const discountAmt = Number(r.discount_total ?? 0);
  const promoAmt = Number(r.promo_total ?? 0);
  const voucherAmt = Number(r.voucher_total ?? 0);
  const serviceAmt = Number(r.service_charge ?? 0);
  const deliveryAmt = Number(r.delivery_fee ?? 0);
  const taxAmt = Number(r.tax_total ?? 0);
  const roundingAmt = Number(r.rounding ?? 0);
  return (
    <>
      {(discountAmt > 0 || promoAmt > 0 || voucherAmt > 0 || serviceAmt > 0 || deliveryAmt > 0 || (taxAmt > 0 && !r.tax_inclusive) || roundingAmt !== 0) && (
        <li
          className="mt-1 space-y-1 border-t py-1.5 text-xs"
          style={{ borderColor: "var(--hairline)" }}
        >
          <div className="ink-soft flex justify-between gap-2">
            <span>Subtotal</span>
            <span className="tabular-nums">{formatRupiah(r.subtotal, lang)}</span>
          </div>
          {discountAmt > 0 && (
            <div className="ink-soft flex justify-between gap-2">
              <span>{t("Diskon", "Discount")}</span>
              <span className="tabular-nums">− {formatRupiah(discountAmt, lang)}</span>
            </div>
          )}
          {promoAmt > 0 && (
            <div className="ink-soft flex justify-between gap-2">
              <span>{t("Promo", "Promo")}</span>
              <span className="tabular-nums">− {formatRupiah(promoAmt, lang)}</span>
            </div>
          )}
          {voucherAmt > 0 && (
            <div className="ink-soft flex justify-between gap-2">
              <span>{t("Voucher", "Voucher")}</span>
              <span className="tabular-nums">− {formatRupiah(voucherAmt, lang)}</span>
            </div>
          )}
          {serviceAmt > 0 && (
            <div className="ink-soft flex justify-between gap-2">
              <span>{t("Service charge", "Service charge")}</span>
              <span className="tabular-nums">{formatRupiah(serviceAmt, lang)}</span>
            </div>
          )}
          {deliveryAmt > 0 && (
            <div className="ink-soft flex justify-between gap-2">
              <span>{t("Ongkir", "Delivery fee")}</span>
              <span className="tabular-nums">{formatRupiah(deliveryAmt, lang)}</span>
            </div>
          )}
          {taxAmt > 0 && !r.tax_inclusive && (
            <div className="ink-soft flex justify-between gap-2">
              <span>{r.tax_label || t("Pajak", "Tax")}</span>
              <span className="tabular-nums">{formatRupiah(taxAmt, lang)}</span>
            </div>
          )}
          {roundingAmt !== 0 && (
            <div className="ink-soft flex justify-between gap-2">
              <span>{t("Pembulatan", "Rounding")}</span>
              <span className="tabular-nums">
                {roundingAmt > 0 ? "+ " : "− "}
                {formatRupiah(Math.abs(roundingAmt), lang)}
              </span>
            </div>
          )}
        </li>
      )}
    </>
  );
}

function TransactionRow({ order, tz, dayStart }: { order: OrderRow; tz?: string; dayStart: number }) {
  const { lang, t } = useLang();
  const [open, setOpen] = useState(false);
  const receipt = useOwnerData<Receipt>(open ? `/api/orders/${order.id}/receipt` : null);
  const later = refundedLater(order, tz, dayStart);
  const chip = statusChip(order, lang, later);
  // Struck through = not in this day's total: voided, or given back the same day.
  const outOfTotal = order.status === "voided" || (order.status === "refunded" && !!order.reversed_at && !later);

  return (
    <li>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="list-row list-row-action"
        style={{ ["--row-inset" as string]: "4.25rem" }}
      >
        <span className="ink-faint w-11 shrink-0 text-[13px] tabular-nums">
          {timeLabel(new Date(order.sold_at), tz, lang)}
        </span>
        <div className="min-w-0 flex-1">
          <p className="mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm font-medium">
            <span className="tabular-nums [overflow-wrap:anywhere]">
              {order.order_no ? `${t("Pesanan", "Order")} ${order.order_no}` : `#${order.number}`}
            </span>
            {chip && <span className={`${chip.cls} shrink-0`}>{chip.text}</span>}
            {order.entry_source === "manual_backdated" && (
              <span className="pill-quiet shrink-0">{t("dari nota kertas", "from paper slip")}</span>
            )}
          </p>
          <p className="ink-faint text-xs leading-snug tabular-nums [overflow-wrap:anywhere]">
            {order.order_no ? `#${order.number} · ` : ""}
            {itemsOn(order)} {t("item", itemsOn(order) === 1 ? "item" : "items")}
            {order.staff_name ? ` · ${t("oleh", "by")} ${order.staff_name}` : ""}
            {order.customer_name ? ` · ${order.customer_name}` : ""}
          </p>
        </div>
        <span
          className={`shrink-0 text-sm font-semibold tabular-nums ${
            outOfTotal ? "ink-faint line-through" : ""
          }`}
        >
          {formatRupiah(order.total, lang)}
        </span>
        <IconChevronDown
          className={`row-chevron h-4 w-4 shrink-0 transition-transform duration-200 ${
            open ? "rotate-180" : ""
          }`}
          aria-hidden
        />
      </button>

      {open && (
        <div className="receipt-lines">
          {receipt.loading && !receipt.data && <Skeleton className="h-16" />}
          {!receipt.loading && receipt.error && !receipt.data && (
            <p className="ink-soft py-2 text-xs">
              {t("Gagal memuat isi struk.", "Failed to load receipt items.")}{" "}
              <button onClick={receipt.reload} className="font-semibold underline">
                {t("Coba lagi", "Try again")}
              </button>
            </p>
          )}
          {receipt.data && (() => {
            const r = receipt.data;
            const reversed = order.status === "refunded" || order.status === "voided";
            const netPaid = r.payments
              ? r.payments.reduce((sum, p) => sum + Number(p.amount), 0)
              : reversed
                ? 0
                : Number(r.total);
            return (
              <ul>
                <ReceiptLines receipt={r} refunded={order.status === "refunded"} />
                <ReceiptSums receipt={r} />
                {reversed ? (
                  <>
                    <li
                      className="ink-soft mt-1 flex items-center justify-between border-t pt-2 text-xs"
                      style={{ borderColor: "var(--hairline)" }}
                    >
                      <span>{t("Total awal", "Original total")}</span>
                      <span className={`tabular-nums ${order.status === "voided" ? "line-through" : ""}`}>
                        {formatRupiah(r.total, lang)}
                      </span>
                    </li>
                    <li className="mt-1 flex items-center justify-between text-sm font-semibold">
                      <span>
                        {order.status === "voided"
                          ? t("Total akhir (dibatalkan)", "Net total (voided)")
                          : t("Total bersih setelah refund", "Net after refund")}
                      </span>
                      <span className="tabular-nums">{formatRupiah(Math.max(0, netPaid), lang)}</span>
                    </li>
                  </>
                ) : (
                  <li
                    className="mt-1 flex items-center justify-between border-t pt-2 text-sm font-semibold"
                    style={{ borderColor: "var(--hairline)" }}
                  >
                    <span>Total</span>
                    <span className="tabular-nums">{formatRupiah(r.total, lang)}</span>
                  </li>
                )}
              </ul>
            );
          })()}
        </div>
      )}
    </li>
  );
}

/** A bill the kitchen had and nobody paid. It stands between the sales of its day
 *  at the time it was cancelled, and counts in none of the figures. */
function CancelledRow({ bill, tz }: { bill: CancelledBill; tz?: string }) {
  const { lang, t } = useLang();
  const [open, setOpen] = useState(false);
  const receipt = useOwnerData<Receipt>(open ? `/api/orders/${bill.id}/receipt` : null);
  const table = bareTable(bill.table_label);

  return (
    <li>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="list-row list-row-action"
        style={{ ["--row-inset" as string]: "4.25rem" }}
      >
        <span className="ink-faint w-11 shrink-0 text-[13px] tabular-nums">{timeLabel(new Date(bill.cancelled_at), tz, lang)}</span>
        <div className="min-w-0 flex-1">
          <p className="mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm font-medium">
            <span className="tabular-nums [overflow-wrap:anywhere]">
              {bill.order_no ? `${t("Pesanan", "Order")} ${bill.order_no}` : `#${bill.number}`}
            </span>
            <span className="pill-bad shrink-0">{t("dibatalkan sebelum dibayar", "cancelled before payment")}</span>
          </p>
          <p className="ink-faint text-xs leading-snug tabular-nums [overflow-wrap:anywhere]">
            {table ? `${t("Meja", "Table")} ${table} · ` : ""}
            {bill.item_count} {t("item", bill.item_count === 1 ? "item" : "items")}
            {bill.cancelled_by ? ` · ${t("oleh", "by")} ${bill.cancelled_by}` : ""}
          </p>
          {bill.reason && <p className="ink-soft mt-0.5 text-xs leading-snug [overflow-wrap:anywhere]">“{bill.reason}”</p>}
        </div>
        <span className="ink-faint shrink-0 text-sm font-semibold tabular-nums line-through">{formatRupiah(bill.total, lang)}</span>
        <IconChevronDown
          className={`row-chevron h-4 w-4 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
          aria-hidden
        />
      </button>

      {open && (
        <div className="receipt-lines">
          {receipt.loading && !receipt.data && <Skeleton className="h-16" />}
          {!receipt.loading && receipt.error && !receipt.data && (
            <p className="ink-soft py-2 text-xs">
              {t("Gagal memuat isi tagihan.", "Failed to load what was on the bill.")}{" "}
              <button onClick={receipt.reload} className="font-semibold underline">
                {t("Coba lagi", "Try again")}
              </button>
            </p>
          )}
          {receipt.data && (
            <ul>
              <ReceiptLines receipt={receipt.data} />
              <ReceiptSums receipt={receipt.data} />
              {bill.taken_off.map((l, i) => (
                <li key={i} className="flex items-center gap-3 py-2">
                  <ItemIcon name={l.name} className="h-7 w-7 rounded-lg" />
                  <div className="min-w-0 flex-1">
                    <p className="ink-soft text-sm [overflow-wrap:anywhere]">
                      {formatQty(Number(l.quantity), lang)}× {l.name}
                      {l.size ? ` · ${l.size}` : ""}
                    </p>
                    {l.modifiers.length > 0 && <p className="ink-faint text-xs [overflow-wrap:anywhere]">{l.modifiers.join(", ")}</p>}
                    <p className="ink-faint text-xs [overflow-wrap:anywhere]">
                      {t("Dibatalkan lebih dulu", "Cancelled earlier")}
                      {l.reason ? `: “${l.reason}”` : ""}
                    </p>
                  </div>
                  <span className="ink-faint shrink-0 text-right text-xs tabular-nums line-through">{formatRupiah(l.line_total, lang)}</span>
                </li>
              ))}
              <li className="ink-soft mt-1 flex items-center justify-between border-t pt-2 text-xs" style={{ borderColor: "var(--hairline)" }}>
                <span>{t("Total tagihan", "Bill total")}</span>
                <span className="tabular-nums line-through">{formatRupiah(bill.total, lang)}</span>
              </li>
              <li className="mt-1 text-xs leading-snug">
                {t(
                  "Belum dibayar waktu dibatalkan, jadi tidak dihitung sebagai penjualan.",
                  "Not paid when it was cancelled, so it does not count as a sale."
                )}
              </li>
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

export function TransactionHistory({
  orders,
  cancelled = [],
  days,
  details,
  loading,
  error,
  onRetry,
  filtered,
  onReset,
  tz,
  dayStart,
  taxed,
}: {
  orders: OrderRow[];
  cancelled?: CancelledBill[];
  days?: OrdersPage["days"];
  details?: OrdersPage["day_details"];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  filtered: boolean;
  onReset?: () => void;
  tz?: string;
  dayStart: number;
  taxed: boolean;
}) {
  const { lang, t } = useLang();
  const [openDays, setOpenDays] = useState<Record<string, boolean>>({});
  // Sales and bills nobody paid in one list, newest first, each on its own day.
  const entries = [
    ...orders.map((order) => ({ at: new Date(order.sold_at), order, bill: null })),
    ...cancelled.map((bill) => ({ at: new Date(bill.cancelled_at), order: null, bill })),
  ];
  if (cancelled.length > 0) entries.sort((a, b) => b.at.getTime() - a.at.getTime());
  const groups = groupByDay(entries, (e) => e.at, tz, dayStart, lang);
  // A day with only a refund has no receipt of its own; the server names it with count 0.
  for (const [key, whole] of Object.entries(days ?? {})) {
    if (whole.count > 0 || groups.some((g) => g.key === key)) continue;
    const date = new Date(Date.parse(`${key}T12:00:00Z`) + dayStart * 3_600_000);
    groups.push({ key, date, label: dayLabel(date, tz, dayStart, new Date(), lang), rows: [] });
  }
  groups.sort((a, b) => b.key.localeCompare(a.key));
  const isOpen = (key: string, label: string) => openDays[key] ?? isRecentDayLabel(label);
  const toggle = (key: string, label: string) =>
    setOpenDays((o) => ({ ...o, [key]: !(o[key] ?? isRecentDayLabel(label)) }));

  if (loading && groups.length === 0) return <ListSkeleton rows={5} bare />;
  if (error && groups.length === 0) {
    return <ErrorState onRetry={onRetry} />;
  }
  if (groups.length === 0) {
    return (
        <EmptyState
          icon={<IconReceipt className="h-5 w-5" />}
          title={
            filtered
              ? t("Tidak ada transaksi yang cocok", "No matching transactions")
              : t("Belum ada transaksi", "No transactions yet")
          }
          action={
            filtered && onReset ? (
              <button type="button" onClick={onReset} className="btn-quiet px-4 py-2 text-sm">
                {t("Reset saringan", "Reset filters")}
              </button>
            ) : !filtered ? (
              <Link href="/settings" className="btn-quiet px-4 py-2 text-sm">
                {t("Buka tautan kasir", "Open POS till link")}
              </Link>
            ) : undefined
          }
        >
          {filtered
            ? t("Coba ubah tanggal atau pilih kasir lain.", "Try changing the dates or selecting another cashier.")
            : t(
                "Transaksi dari layar kasir akan muncul di sini begitu staf mencatat penjualan pertama.",
                "Sales from the POS till will appear here as soon as staff ring up the first order."
              )}
        </EmptyState>
    );
  }

  return (
    // The page before stays while the next one loads: the list does not fold up and jump.
    <DayList className={loading ? "opacity-60 transition-opacity" : "transition-opacity"} busy={loading}>
      {groups.map((group) => {
        const whole = days?.[group.key];
        const detail = details?.[group.key];
        const sold = group.rows.flatMap((e) => (e.order ? [e.order] : []));
        const dayCount = (whole?.count ?? sold.length) - (detail?.voided ?? 0);
        const givenBack = Number(detail?.refunded_earlier ?? 0);
        const dayTotal =
          whole !== undefined
            ? Number(whole.total)
            : sold.reduce((sum, o) => sum + (o.status === "voided" ? 0 : Number(o.total)), 0);
        return (
          <DayGroup
            key={group.key}
            label={group.label}
            sub={daySubLabel(group.date, tz, dayStart, new Date(), lang)}
            meta={
              // Two short lines inside the height the row has anyway.
              <span className="block text-right leading-[17px]">
                <span className="ink-faint font-normal">
                  {dayCount} {t("transaksi", dayCount === 1 ? "sale" : "sales")}
                </span>
                <span className="ink-faint mx-1.5" aria-hidden>·</span>
                {formatRupiah(dayTotal, lang)}
                {taxed && <span className="ink-faint block text-[11.5px] font-normal leading-[14px]">{t("termasuk pajak", "incl. tax")}</span>}
              </span>
            }
            open={isOpen(group.key, group.label)}
            onToggle={() => toggle(group.key, group.label)}
            count={group.rows.length}
          >
            {givenBack > 0 && (
              <li className="list-row row-plain">
                <p className="ink-soft min-w-0 flex-1 text-[13px]">
                  {t("Refund untuk struk dari hari lain", "Refunds for receipts from other days")}
                </p>
                <span className="shrink-0 text-sm font-semibold tabular-nums">− {formatRupiah(givenBack, lang)}</span>
              </li>
            )}
            {group.rows.map(({ order, bill }) =>
              order ? (
                <TransactionRow key={order.id} order={order} tz={tz} dayStart={dayStart} />
              ) : (
                <CancelledRow key={bill.id} bill={bill} tz={tz} />
              )
            )}
          </DayGroup>
        );
      })}
    </DayList>
  );
}
