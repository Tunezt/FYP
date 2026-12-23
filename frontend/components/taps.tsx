"use client";

import { useLayoutEffect, useRef, type HTMLAttributes } from "react";

// Quick second taps. Shared by every screen: a tap meant for what was just there
// must never press what took its place.

export const SETTLE_MS = 500;
/** A second tap of the same finger lands about here. */
const SAME_SPOT_PX = 60;

export type Spot = { x: number; y: number };

/** Lets no taps through on `on` for half a second (`ms`) from now: a quick second tap
 *  was meant for the button that was there before, not for the one that took
 *  its place under the finger. With a `spot`, only taps around it wait. Only
 *  fingers and the mouse do; the keyboard (a click without a press) works right
 *  away. Returns how to stop. */
export function holdTaps(on: HTMLElement | Window, spot?: Spot, ms = SETTLE_MS): () => void {
  let since = Infinity;
  let early = false;
  // Counted from when the change is on screen, not from when it was asked for.
  const frame = requestAnimationFrame(() => {
    since = performance.now();
  });
  // The time of the tap itself: on a busy tablet it is handled later.
  const tooSoon = (e: MouseEvent) => !(e.timeStamp - since >= ms) && (!spot || Math.hypot(e.clientX - spot.x, e.clientY - spot.y) <= SAME_SPOT_PX);
  const stop = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const press = (e: Event) => {
    early = tooSoon(e as MouseEvent);
  };
  const mouse = (e: Event) => {
    if (early || tooSoon(e as MouseEvent)) stop(e as MouseEvent); // no field may take the focus either
  };
  const click = (e: Event) => {
    if ((e as MouseEvent).detail > 0 && (early || tooSoon(e as MouseEvent))) stop(e as MouseEvent);
  };
  on.addEventListener("pointerdown", press, true);
  on.addEventListener("mousedown", mouse, true);
  on.addEventListener("click", click, true);
  return () => {
    cancelAnimationFrame(frame);
    on.removeEventListener("pointerdown", press, true);
    on.removeEventListener("mousedown", mouse, true);
    on.removeEventListener("click", click, true);
  };
}

/** Anything that comes up over the till. It takes no taps for its first half
 *  second, and when a tap closes it, the till underneath takes none on that
 *  same spot for as long. A tap anywhere else goes through at once.
 *  A new `step` counts as a new screen. `wait={false}` leaves out the first
 *  part, for the PIN pad, where digits follow each other quickly. */
export function Arriving({ step, wait = true, ...props }: HTMLAttributes<HTMLDivElement> & { step?: string; wait?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (wait && ref.current ? holdTaps(ref.current) : undefined), [step, wait]);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    let last: Spot | null = null;
    const tapped = (e: MouseEvent) => {
      if (e.detail > 0) last = { x: e.clientX, y: e.clientY };
    };
    // Closed from the keyboard: there is no second tap to wait for.
    const typed = () => {
      last = null;
    };
    box.addEventListener("click", tapped, true);
    window.addEventListener("keydown", typed, true);
    return () => {
      box.removeEventListener("click", tapped, true);
      window.removeEventListener("keydown", typed, true);
      if (last) window.setTimeout(holdTaps(window, last), SETTLE_MS * 3); // long enough for a slow finger to lift
    };
  }, []);

  return <div ref={ref} {...props} />;
}
