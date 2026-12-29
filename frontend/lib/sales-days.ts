// One page of Penjualan as days: sales, and bills nobody paid, newest first.

import { dayLabel, groupByDay } from "@/lib/dates";
import type { Lang } from "@/lib/i18n";
import type { CancelledBill, OrderRow, OrdersPage, TakenOff } from "@/lib/types";

type Entry = { at: Date; order: OrderRow; bill: null } | { at: Date; order: null; bill: CancelledBill };

export type SalesDay = {
  key: string;
  date: Date;
  label: string;
  rows: Entry[];
  /** The whole day, also when only a part of it stands on this page. */
  count: number;
  total: number;
  /** Given back that day for bills of other days. */
  givenBack: number;
};

export function salesDays(page: OrdersPage | null | undefined, tz: string | undefined, dayStart: number, lang: Lang): SalesDay[] {
  if (!page) return [];
  const { days, day_details: details, cancelled = [] } = page;
  // Each stands on the day it happened: a cancelled bill at the time it was cancelled.
  const entries: Entry[] = [
    ...page.rows.map((order) => ({ at: new Date(order.sold_at), order, bill: null })),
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
  return groups.map((g) => {
    const whole = days?.[g.key];
    const sold = g.rows.flatMap((e) => (e.order ? [e.order] : []));
    return {
      ...g,
      count: (whole?.count ?? sold.length) - (details?.[g.key]?.voided ?? 0),
      total: whole ? Number(whole.total) : sold.reduce((sum, o) => sum + (o.status === "voided" ? 0 : Number(o.total)), 0),
      givenBack: Number(details?.[g.key]?.refunded_earlier ?? 0),
    };
  });
}

/** What was cancelled off a bill that was paid. Null when there is nothing to say, or an older server does not. */
export function takenOffSum(lines: TakenOff[] | undefined): { items: number; total: number } | null {
  if (!lines?.length) return null;
  return {
    // Cups, not lines; half a kilo is one.
    items: lines.reduce((n, l) => n + (Number.isInteger(Number(l.quantity)) ? Number(l.quantity) : 1), 0),
    total: lines.reduce((sum, l) => sum + Number(l.line_total), 0),
  };
}
