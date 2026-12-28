/** What the owner reads in the first days, when most of a month is still empty. */
import type { Overview, TrendPoint } from "@/lib/types";

/** The days this café has been selling: before its first sale there was nothing to average.
 * An older server does not say which those are; then every day counts, as before. */
export const daysSelling = (points: TrendPoint[]) => points.filter((p) => !p.before_first_sale);

/** Average revenue across completed days (excluding the final in-progress day)
 * so an early-morning Rp 0 never drags the reference figure down. */
export function completedAverage(points: TrendPoint[]): number | null {
  const days = daysSelling(points);
  if (days.length < 3) return null;
  const completed = days.slice(0, -1);
  return completed.reduce((sum, p) => sum + p.revenue, 0) / completed.length;
}

/** The same with today in it: what came in, over the days it came in. */
export function averageWithToday(points: TrendPoint[]): number | null {
  const days = daysSelling(points);
  return days.length ? days.reduce((sum, p) => sum + p.revenue, 0) / days.length : null;
}

/** The three first steps, each done or not; null when the list is not for this café any more.
 * It stays until the first sale. An older server does not say whether there was one: then only a
 * café without items gets the list, as before. */
export function firstSteps(
  o: Pick<Overview, "ever_sold" | "till_opened" | "today_revenue" | "month_net">,
  has: { items: number; staff: number; revenue: number },
): [boolean, boolean, boolean] | null {
  if (o.ever_sold === undefined ? has.items > 0 || o.today_revenue !== 0 || o.month_net !== 0 || has.revenue !== 0 : o.ever_sold) return null;
  return [has.items > 0, has.staff > 0 && !!o.till_opened, false];
}
