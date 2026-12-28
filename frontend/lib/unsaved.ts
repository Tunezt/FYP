"use client";

import { useEffect, useRef } from "react";

// What the owner is filling in and has not saved. Anything about to throw it
// away (a sheet closing, a link, the back button, a reload) asks first; the
// question itself is drawn once, by UnsavedGate.

const open = new Set<symbol>();
const heard = new Set<() => void>();
const tell = () => heard.forEach((f) => f());

/** Is anything on the page still being filled in? */
export const hasUnsaved = () => open.size > 0;
export function onUnsavedChange(f: () => void) {
  heard.add(f);
  return () => void heard.delete(f);
}

let gate: ((then: () => void) => void) | null = null;
export function setGate(f: typeof gate) {
  gate = f;
}
/** Asks, and does `then` only when the answer is to leave it. */
export const askFirst = (then: () => void) => (gate ? gate(then) : then());

/** While `dirty`, leaving this page asks first. */
export function useUnsaved(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const me = Symbol();
    open.add(me);
    tell();
    return () => {
      open.delete(me);
      tell();
    };
  }, [dirty]);
}

// The windows (sheets) that are open, the one on top last. On a phone the back
// button closes that one instead of leaving the page behind it.
const windows: (() => void)[] = [];
export const topWindow = (): (() => void) | undefined => windows[windows.length - 1];

/** While `open`, the back button does `close`. */
export function useBackCloses(open: boolean, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const me = () => latest.current();
    windows.push(me);
    tell();
    return () => {
      windows.splice(windows.indexOf(me), 1);
      tell();
    };
  }, [open]);
}

/** Two drafts that would save the same thing. */
export const sameDraft = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
