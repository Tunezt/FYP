"use client";

import { useRef } from "react";
import { ApiError } from "@/lib/api";

type Fields = Record<string, unknown>;

/** What a form sends when it is saved: only what was changed here, so it cannot
 *  undo what somebody changed on another screen meanwhile, and in `was` what
 *  those fields said when it was opened (backend/app/core/stale.py). An older
 *  server ignores `was`. */
export function changesOnly(before: Fields, after: Fields, stored: Fields): Fields {
  const changed = Object.entries(after).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k]));
  return { ...Object.fromEntries(changed), was: Object.fromEntries(changed.map(([k]) => [k, (k in stored ? stored[k] : before[k]) ?? null])) };
}

/** After "Sudah diubah di layar lain" the owner knows the present value: the
 *  next save counts from there. */
export function useSeen() {
  const seen = useRef<Fields>({});
  return useRef({
    over: (stored: object | null | undefined): Fields => ({ ...stored, ...seen.current }),
    learn: (e: unknown) => {
      if (e instanceof ApiError && e.now) seen.current = { ...seen.current, ...e.now };
    },
    forget: () => {
      seen.current = {};
    },
  }).current;
}
