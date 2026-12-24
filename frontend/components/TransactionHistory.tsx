"use client";

import { useState } from "react";
import Link from "next/link";
import { useOwnerData } from "@/lib/hooks";
import { daySubLabel, groupByDay, isRecentDayLabel, timeLabel } from "@/lib/dates";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import { itemsOn, type OrderRow, type OrdersPage, type Receipt } from "@/lib/types";
import { DayGroup, DayList, EmptyState, ErrorState, ItemIcon, ListSkeleton, Skeleton } from "@/components/ui";
import { IconChevronDown, IconReceipt } from "@/components/icons";

function statusChip(order: OrderRow, lang: Lang) {
  if (order.status === "voided") return { text: lang === "en" ? "voided" : "dibatalkan", cls: "pill-bad" };
  if (order.status === "refunded") return { text: lang === "en" ? "refunded" : "dikembalikan", cls: "pill-warn" };
  return null;
}

function TransactionRow({ order, tz }: { order: OrderRow; tz?: string }) {
  const { lang, t } = useLang();
  const [open, setOpen] = useState(false);
  const receipt = useOwnerData<Receipt>(open ? `/api/orders/${order.id}/receipt` : null);
  const chip = statusChip(order, lang);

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
            order.status === "voided" ? "ink-faint line-through" : ""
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
          {receipt.loading && <Skeleton className="h-16" />}
          {!receipt.loading && receipt.error && (
            <p className="ink-soft py-2 text-xs">
              {t("Gagal memuat isi struk.", "Failed to load receipt items.")}{" "}
              <button onClick={receipt.reload} className="font-semibold underline">
                {t("Coba lagi", "Try again")}
              </button>
            </p>
          )}
          {!receipt.loading && receipt.data && (() => {
            const r = receipt.data;
            const reversed = order.status === "refunded" || order.status === "voided";
            const discountAmt = Number(r.discount_total ?? 0);
            const promoAmt = Number(r.promo_total ?? 0);
            const voucherAmt = Number(r.voucher_total ?? 0);
            const serviceAmt = Number(r.service_charge ?? 0);
            const deliveryAmt = Number(r.delivery_fee ?? 0);
            const taxAmt = Number(r.tax_total ?? 0);
            const roundingAmt = Number(r.rounding ?? 0);
            const netPaid = r.payments
              ? r.payments.reduce((sum, p) => sum + Number(p.amount), 0)
              : reversed
                ? 0
                : Number(r.total);
            return (
              <ul>
                {r.lines.map((line, i) => {
                  const neg = Number(line.quantity) < 0 || Number(line.line_total) < 0;
                  // Before its own discount, the way the receipt works it out.
                  const full = Number(line.unit_price) * Number(line.quantity);
                  const off = neg ? 0 : full - Number(line.line_total);
                  return (
                    <li key={`${line.name}-${i}`} className="flex items-center gap-3 py-2">
                      <ItemIcon name={line.name} className="h-7 w-7 rounded-lg" />
                      <div className="min-w-0 flex-1">
                        <p className={`truncate text-sm ${neg ? "ink-soft" : ""}`}>
                          {neg ? "−" : ""}
                          {formatQty(Math.abs(Number(line.quantity)), lang)}× {line.name}
                          {line.size ? ` · ${line.size}` : ""}
                        </p>
                        {line.modifiers.length > 0 && (
                          <p className="ink-faint truncate text-xs">
                            {line.modifiers.map((m) => m.name).join(", ")}
                          </p>
                        )}
                        {line.notes && <p className="ink-faint truncate text-xs">“{line.notes}”</p>}
                        {off > 0.5 && (
                          <p className="ink-faint text-xs tabular-nums">
                            {t("Diskon", "Discount")} − {formatRupiah(off, lang)}
                          </p>
                        )}
                      </div>
                      <span
                        className={`shrink-0 text-right text-xs tabular-nums ${
                          neg
                            ? `font-medium ${order.status === "refunded" ? "text-[color:var(--warn)]" : "text-[color:var(--bad)]"}`
                            : "ink-soft"
                        }`}
                      >
                        {neg ? `− ${formatRupiah(Math.abs(Number(line.line_total)), lang)}` : formatRupiah(line.line_total, lang)}
                        {off > 0.5 && <s className="ink-faint block">{formatRupiah(full, lang)}</s>}
                      </span>
                    </li>
                  );
                })}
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

export function TransactionHistory({
  orders,
  days,
  loading,
  error,
  onRetry,
  filtered,
  onReset,
  tz,
  dayStart,
}: {
  orders: OrderRow[];
  days?: OrdersPage["days"];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  filtered: boolean;
  onReset?: () => void;
  tz?: string;
  dayStart: number;
}) {
  const { lang, t } = useLang();
  const [openDays, setOpenDays] = useState<Record<string, boolean>>({});
  const groups = groupByDay(orders, (o) => new Date(o.sold_at), tz, dayStart, lang);
  const isOpen = (key: string, label: string) => openDays[key] ?? isRecentDayLabel(label);
  const toggle = (key: string, label: string) =>
    setOpenDays((o) => ({ ...o, [key]: !(o[key] ?? isRecentDayLabel(label)) }));

  if (loading) return <ListSkeleton rows={5} bare />;
  if (error && orders.length === 0) {
    return <ErrorState onRetry={onRetry} />;
  }
  if (orders.length === 0) {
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
    <DayList>
      {groups.map((group) => {
        const whole = days?.[group.key];
        const dayCount = whole?.count ?? group.rows.length;
        const dayTotal =
          whole !== undefined
            ? Number(whole.total)
            : group.rows.reduce((sum, o) => sum + (o.status === "voided" ? 0 : Number(o.total)), 0);
        return (
          <DayGroup
            key={group.key}
            label={group.label}
            sub={daySubLabel(group.date, tz, dayStart, new Date(), lang)}
            meta={
              <>
                <span className="ink-faint font-normal">
                  {dayCount} {t("transaksi", dayCount === 1 ? "sale" : "sales")}
                </span>
                <span className="ink-faint mx-1.5" aria-hidden>·</span>
                {formatRupiah(dayTotal, lang)}
              </>
            }
            open={isOpen(group.key, group.label)}
            onToggle={() => toggle(group.key, group.label)}
            count={group.rows.length}
          >
            {group.rows.map((order) => (
              <TransactionRow key={order.id} order={order} tz={tz} />
            ))}
          </DayGroup>
        );
      })}
    </DayList>
  );
}
