// The café's own clock. Whatever a phone, tablet or laptop is set to, every
// screen shows the times of the café it belongs to (`businesses.timezone`).
// A page says which café it is once its first answer is in; until then, and
// with an older server that does not say, the device's own zone is used.
// Indonesia has no summer time, so one offset per moment is exact.

import { useSyncExternalStore } from "react";

type Clock = { timezone?: string | null; day_start_hour?: number | null };

let zone: string | undefined;
let dayStart = 0;
const listeners = new Set<() => void>();

export function setCafeClock(cafe: Clock | null | undefined): void {
  const nextStart = cafe?.day_start_hour ?? dayStart;
  let nextZone = zone;
  if (cafe?.timezone) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: cafe.timezone });
      nextZone = cafe.timezone;
    } catch {
      /* a zone this browser does not know: keep the one in use */
    }
  }
  if (nextZone === zone && nextStart === dayStart) return;
  zone = nextZone;
  dayStart = nextStart;
  listeners.forEach((tell) => tell());
}

/** The zone to format times in; undefined = the device's own. */
export const cafeZone = (): string | undefined => zone;

/** Draws the component again when the café's clock becomes known or changes. */
export function useCafeClock(): string {
  return useSyncExternalStore(
    (tell) => {
      listeners.add(tell);
      return () => listeners.delete(tell);
    },
    () => `${zone ?? ""}|${dayStart}`,
    () => "|0",
  );
}

/** "YYYY-MM-DD HH:MM:SS" on the café's wall. */
function wall(at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).format(at);
}

/** The café's calendar day, YYYY-MM-DD. */
export const cafeDay = (at: Date = new Date()): string => wall(at).slice(0, 10);

/** The café's business day: 00:15 still belongs to the night before when the
 *  day starts at 04:00. */
export const cafeBusinessDay = (at: Date = new Date()): string =>
  cafeDay(new Date(at.getTime() - dayStart * 3_600_000));

/** Is this of a business day before the one of `now`? `startsAt`: the hour the
 *  café's day starts. An older server does not tell the till, and then no is
 *  the answer: a café that is open past midnight must not be told it forgot. */
export const isEarlierDay = (iso: string, startsAt: number | null | undefined, now: Date = new Date()): boolean => {
  if (startsAt == null) return false;
  const day = (at: Date) => cafeDay(new Date(at.getTime() - startsAt * 3_600_000));
  return day(new Date(iso)) < day(now);
};

export const cafeHour = (at: Date = new Date()): number => Number(wall(at).slice(11, 13));

/** The moment it is "YYYY-MM-DDTHH:MM" in the café. */
export function fromCafeTime(local: string): Date {
  const asUtc = new Date(`${local}Z`);
  const offset = new Date(`${wall(asUtc).replace(" ", "T")}Z`).getTime() - asUtc.getTime();
  return new Date(asUtc.getTime() - offset);
}
