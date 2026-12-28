// Slips of earlier business days that no printer takes any more, to put away together.

import { isEarlierDay } from "@/lib/cafe-clock";

type Slip = { id: string; status: string; created_at: string };

/** Oldest first. Only slips that "Tidak perlu dicetak" is offered for: no paper
 *  of them can exist. `startsAt`: see `isEarlierDay`. */
export function oldSlips<T extends Slip>(slips: T[], startsAt: number | null | undefined, now: Date = new Date()): T[] {
  return slips
    .filter((s) => (s.status === "held" || s.status === "failed") && isEarlierDay(s.created_at, startsAt, now))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Does `one` for every slip, a few at a time, and returns those it failed for.
 *  After a failure nothing new is started: the line is down, not the slip. */
export async function eachSlip(ids: string[], one: (id: string) => Promise<void>, done: (n: number) => void, atOnce = 3): Promise<{ left: string[]; error: unknown }> {
  const todo = [...ids];
  const left: string[] = [];
  let error: unknown = null;
  let n = 0;
  const work = async () => {
    for (let id = todo.shift(); id !== undefined; id = todo.shift()) {
      try {
        await one(id);
        done(++n);
      } catch (e) {
        error ??= e;
        left.push(id, ...todo.splice(0));
      }
    }
  };
  await Promise.all(Array.from({ length: atOnce }, work));
  return { left, error };
}
