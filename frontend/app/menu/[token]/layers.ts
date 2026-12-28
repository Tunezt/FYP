"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { holdTaps, SETTLE_MS, type Spot } from "@/components/taps";

// What lies on top of the menu: a dish, the bag, the table number, the search,
// another round. The phone's back button closes the top one, and a quick second
// tap never presses what comes into view under the finger.

// ── The back button ───────────────────────────────────────────────────────
// Every open layer stands on one history entry of its own. Closed by the back
// button, its entry is already gone; closed any other way, we step back over it.

type Layer = { close: () => void; busy: () => boolean };
const LEVEL = "gmLayer";
/** Bottom to top. */
const layers: Layer[] = [];
/** How many of our own entries the history is standing on now. */
let depth = 0;
/** A step back of our own is under way: it closes nothing. */
let stepping: number | null = null;
let queued = false;
let listening = false;

const levelNow = () => Number((window.history.state as Record<string, unknown> | null)?.[LEVEL] ?? 0);

function follow() {
  queued = false;
  if (stepping !== null || depth === layers.length) return;
  if (depth < layers.length) {
    // The page stays where the guest is reading, whichever entry it stands on.
    window.history.scrollRestoration = "manual";
    while (depth < layers.length) window.history.pushState({ [LEVEL]: ++depth }, "");
    return;
  }
  // The answer is a popstate; a browser that sends none must not leave us waiting.
  stepping = window.setTimeout(() => {
    stepping = null;
    depth = levelNow();
  }, 1000);
  window.history.go(layers.length - depth);
}

/** Once everything that closes or opens together has done so. */
function followSoon() {
  if (queued) return;
  queued = true;
  queueMicrotask(follow);
}

function onPop() {
  depth = levelNow();
  if (stepping !== null) {
    window.clearTimeout(stepping);
    stepping = null;
  } else {
    lastTap = null; // no finger on the page: no second tap to wait for
    while (layers.length > depth && !layers[layers.length - 1].busy()) layers.pop()!.close();
  }
  if (depth === 0)
    window.setTimeout(() => {
      if (depth === 0) window.history.scrollRestoration = "auto";
    }, 100);
  followSoon();
}

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener("popstate", onPop);
  window.addEventListener("click", (e) => e.detail > 0 && (lastTap = { x: e.clientX, y: e.clientY }), true);
  window.addEventListener("keydown", () => (lastTap = null), true);
  // Reloaded with a layer open: it is closed now, so its entry goes too.
  depth = levelNow();
  followSoon();
}

/** While `open`, the phone's back button calls `close` instead of leaving the
 *  menu. While `busy` it does nothing at all. */
export function useBackCloses(open: boolean, close: () => void, busy = false) {
  const now = useRef({ close, busy });
  now.current = { close, busy };
  useEffect(() => {
    listen();
    if (!open) return;
    const layer: Layer = { close: () => now.current.close(), busy: () => now.current.busy };
    layers.push(layer);
    followSoon();
    return () => {
      const at = layers.indexOf(layer);
      if (at >= 0) layers.splice(at, 1);
      followSoon();
    };
  }, [open]);
}

// ── The second tap ────────────────────────────────────────────────────────

let lastTap: Spot | null = null;
/** The old sheet is gone after 240 ms; from there the usual half second. */
const HOLD_MS = 240 + SETTLE_MS;

/** Rows moved without a tap of the guest: for half a second no tap counts, wherever it lands. */
export function settleRows() {
  window.setTimeout(holdTaps(window), SETTLE_MS * 3);
}

/** Something else is under the finger now: another tap on that spot waits. */
export function settleTaps() {
  if (lastTap) window.setTimeout(holdTaps(window, lastTap, HOLD_MS), HOLD_MS + 1000); // long enough for a slow finger to lift
}

/** The same, each time `what` changes; `from`: what it was before it was first here. */
export function useSettle(what: unknown, from = what) {
  const was = useRef(from);
  useLayoutEffect(() => {
    if (was.current === what) return;
    was.current = what;
    settleTaps();
  }, [what]);
}
