"use client";

import { useState } from "react";
import Link from "next/link";
import { useOwnerData } from "@/lib/hooks";
import { daySubLabel, groupByDay, isRecentDayLabel, timeLabel } from "@/lib/dates";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import type { OrderRow, OrdersPage, Receipt } from "@/lib/types";
import { DayGroup, EmptyState, ErrorState, Glass, ItemIcon, ListSkeleton, Skeleton } from "@/components/ui";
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
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
            {order.order_no ? (
              <>
                <span className="tabular-nums">
                  {t("Pesanan", "Order")} {order.order_no}
                </span>
                <span className="ink-faint tabular-nums">#{order.number}</span>
              </>
            ) : (
              <span className="tabular-nums">#{order.number}</span>
            )}
            {chip && <span className={chip.cls}>{chip.text}</span>}
            {order.entry_source === "manual_backdated" && (
              <span className="pill-quiet">{t("dari nota kertas", "from paper slip")}</span>
            )}
          </p>
          <p className="ink-faint truncate text-xs">
            {order.line_count} {t("item", order.line_count === 1 ? "item" : "items")}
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
          {!receipt.loading && receipt.data && (
            <ul>
              {receipt.data.lines.map((line, i) => (
                <li key={`${line.name}-${i}`} className="flex items-center gap-3 py-1.5">
                  <ItemIcon name={line.name} className="h-7 w-7 rounded-lg text-[10px]" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">
                      {formatQty(line.quantity, lang)}× {line.name}
                      {line.size ? ` · ${line.size}` : ""}
                    </p>
                    {line.modifiers.length > 0 && (
                      <p className="ink-faint truncate text-xs">
                        {line.modifiers.map((m) => m.name).join(", ")}
                      </p>
                    )}
                    {line.notes && <p className="ink-faint truncate text-xs">“{line.notes}”</p>}
                  </div>
                  <span className="ink-soft shrink-0 text-xs tabular-nums">
                    {formatRupiah(line.line_total, lang)}
                  </span>
                </li>
              ))}
              <li
                className="mt-1 flex items-center justify-between border-t pt-2 text-sm font-semibold"
                style={{ borderColor: "var(--hairline)" }}
              >
                <span>Total</span>
                <span className="tabular-nums">{formatRupiah(receipt.data.total, lang)}</span>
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

  if (loading) return <ListSkeleton rows={5} withHeader className="mt-4" />;
  if (error && orders.length === 0) {
    return (
      <Glass className="mt-3">
        <ErrorState onRetry={onRetry} />
      </Glass>
    );
  }
  if (orders.length === 0) {
    return (
      <Glass className="mt-3">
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
      </Glass>
    );
  }

  return (
    <div className="mt-4">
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
    </div>
  );
}
