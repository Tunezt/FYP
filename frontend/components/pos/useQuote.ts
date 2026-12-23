"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";

const DEBOUNCE_MS = 150;
/** Longer than a normal answer: past this the old figure is taken off the screen. */
const SLOW_MS = 700;
/** No answer at all after this long counts as a failure, so a hung connection
 *  is retried too. The answer is still welcome if it comes later. */
const GIVE_UP_MS = 8000;
const RETRY_MS = 3000;

/** Where the total stands:
 *  `ok`       the server priced exactly what is on the order now
 *  `brief`    the order just changed, the answer is a moment away
 *  `slow`     still no answer: say so instead of showing an old figure
 *  `failed`   no answer; asked again every few seconds until there is one */
export type QuoteState = "ok" | "brief" | "slow" | "failed";

/** The server's price for the order on screen, and nothing else. An answer is
 *  kept together with the exact request it belongs to, so a figure from before
 *  a change, or one that arrives late, can never be charged.
 *  `order` says whose order it is: another order's figure is never shown, not
 *  even for the moment it takes to price this one. */
export function useQuote<Q>(body: object | null, order: string, token: string | null, onPriced: () => void) {
  const key = body ? JSON.stringify(body) : null;
  const [last, setLast] = useState<{ key: string; order: string; quote: Q } | null>(null);
  // `detail` is the server's own reason; null means it could not be reached.
  const [failed, setFailed] = useState<{ detail: string | null } | null>(null);
  const [slowKey, setSlowKey] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  const pricedKey = useRef<string | null>(null);
  const priced = useRef(onPriced);
  priced.current = onPriced;
  const orderNow = useRef(order);
  orderNow.current = order;

  useEffect(() => {
    if (key === null) {
      pricedKey.current = null;
      setLast(null);
      setFailed(null);
      setSlowKey(null);
      return;
    }
    // Everything started for this key dies with it: a late answer to an older
    // one is dropped, whatever order they arrive in.
    let alive = true;
    let done = false;
    let retry: number | undefined;
    let giveUp: number | undefined;
    const slow = window.setTimeout(() => setSlowKey(key), SLOW_MS);

    function ask(first: boolean) {
      let answered = false;
      const fail = (detail: string | null) => {
        if (!alive || done || answered) return;
        answered = true;
        window.clearTimeout(giveUp);
        // A second look at a price already known may fail without harm.
        if (pricedKey.current === key) return;
        setFailed({ detail });
        retry = window.setTimeout(() => ask(false), RETRY_MS);
      };
      giveUp = window.setTimeout(() => fail(null), GIVE_UP_MS);
      api<Q>("/pos/quote", { token, body: JSON.parse(key!) }).then(
        (quote) => {
          if (!alive) return;
          done = true;
          window.clearTimeout(giveUp);
          window.clearTimeout(retry);
          window.clearTimeout(slow);
          pricedKey.current = key;
          setLast({ key: key!, order: orderNow.current, quote });
          setFailed(null);
          setSlowKey(null);
          if (first) priced.current();
        },
        (e: unknown) => fail(e instanceof ApiError && e.status < 500 ? e.detail : null)
      );
    }
    const start = window.setTimeout(() => ask(true), DEBOUNCE_MS);
    return () => {
      alive = false;
      window.clearTimeout(start);
      window.clearTimeout(slow);
      window.clearTimeout(giveUp);
      window.clearTimeout(retry);
    };
  }, [key, token, again]);

  const fresh = key !== null && last?.key === key ? last.quote : null;
  const state: QuoteState = fresh || key === null ? "ok" : failed ? "failed" : slowKey === key ? "slow" : "brief";
  return {
    /** Only this one may be charged. */
    fresh,
    /** What the screen may show: for a blink after a change, still the last figure. */
    shown: fresh ?? (state === "brief" && last?.order === order ? last.quote : null),
    last: last?.quote ?? null,
    state,
    failed: state === "failed" ? failed : null,
    /** Ask once more. A figure that is not for this order goes off the screen at once. */
    recheck: useCallback(() => {
      setSlowKey(key);
      setAgain((n) => n + 1);
    }, [key]),
  };
}
