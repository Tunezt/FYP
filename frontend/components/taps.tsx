"use client";

import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type RefObject } from "react";

// Quick second taps. Shared by every screen: a tap meant for what was just there
// must never press what took its place.

export const SETTLE_MS = 500;
/** A second tap of the same finger lands about here. */
const SAME_SPOT_PX = 60;
/** How long a slow server may take to change what is under the finger. */
const WATCH_MS = 15000;
/** After a press the tapped spot is looked at on every frame for this long, then ten
 *  times a second: a frame costs a cheap tablet a third of its processor. */
const CLOSE_MS = 1500;

export type Spot = { x: number; y: number };

/** Lets no taps through on `on` for half a second (`ms`) from now: a quick second tap
 *  was meant for the button that was there before, not for the one that took
 *  its place under the finger. With a `spot`, only taps around it wait. Only
 *  fingers and the mouse do; the keyboard (a click without a press) works right
 *  away. `press` is a press that is under way right now. Returns how to stop. */
export function holdTaps(on: HTMLElement | Window, spot?: Spot, ms = SETTLE_MS, press?: MouseEvent): () => void {
  let since = Infinity;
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
  let early = !!press && tooSoon(press);
  const pressed = (e: Event) => {
    early = tooSoon(e as MouseEvent);
  };
  const mouse = (e: Event) => {
    if (early || tooSoon(e as MouseEvent)) stop(e as MouseEvent); // no field may take the focus either
  };
  const click = (e: Event) => {
    if ((e as MouseEvent).detail > 0 && (early || tooSoon(e as MouseEvent))) stop(e as MouseEvent);
  };
  on.addEventListener("pointerdown", pressed, true);
  on.addEventListener("mousedown", mouse, true);
  on.addEventListener("click", click, true);
  return () => {
    cancelAnimationFrame(frame);
    on.removeEventListener("pointerdown", pressed, true);
    on.removeEventListener("mousedown", mouse, true);
    on.removeEventListener("click", click, true);
  };
}

/** The Enter that closed a window, also held down or pressed twice, does not press
 *  the button that gets the focus back. */
function restEnter(button: HTMLButtonElement) {
  const since = performance.now();
  const stop = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.repeat || performance.now() - since < SETTLE_MS)) e.preventDefault();
  };
  button.addEventListener("keydown", stop);
  button.addEventListener("keypress", stop); // of that same press: the focus moved in between
  button.addEventListener(
    "blur",
    () => {
      button.removeEventListener("keydown", stop);
      button.removeEventListener("keypress", stop);
    },
    { once: true }
  );
}

const REACHABLE = "button, input, select, textarea, a[href], [tabindex]";
const seen = (el: Element) => el.getClientRects().length > 0;

/** The keyboard stays in the window that lies on top: Tab goes round inside it,
 *  and once it is closed from the keyboard the button that opened it has the
 *  focus again. After a tap nothing is given back: no ring, no on-screen keyboard. */
function useKeepFocus(ref: RefObject<HTMLDivElement | null>) {
  // Asked while rendering: a field with autoFocus takes the focus right after.
  const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
  useEffect(() => {
    const box = ref.current;
    const win = box?.matches("[aria-modal=true]") ? box : box?.querySelector<HTMLElement>("[aria-modal=true]");
    if (!win) return;
    let byKey = "";
    if (seen(win) && !win.contains(document.activeElement)) {
      win.tabIndex = -1;
      win.style.outline = "none";
      win.focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      byKey = e.key;
      if (e.key !== "Tab" || [...document.querySelectorAll("[aria-modal=true]")].filter(seen).at(-1) !== win) return;
      const at = document.activeElement;
      if (at?.closest(".popover-panel")) return; // an open list has its own order
      const all = [...win.querySelectorAll<HTMLElement>(REACHABLE)].filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && seen(el));
      const [first, last] = [all[0], all.at(-1)];
      const inside = at !== win && win.contains(at);
      if (!first || !last || (inside && at !== (e.shiftKey ? first : last))) return;
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    };
    const onPress = () => {
      byKey = "";
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPress, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPress, true);
      // Only when nothing took the focus: the next window may have it already.
      if (!byKey || document.activeElement !== document.body || !(opener instanceof HTMLButtonElement)) return;
      opener.focus({ preventScroll: true });
      if (byKey === "Enter") restEnter(opener);
    };
  }, [ref, opener]);
}

/** Anything that comes up over the till. It takes no taps for its first half
 *  second, and when a tap closes it, the till underneath takes none on that
 *  same spot for as long. A tap anywhere else goes through at once.
 *  A new `step` counts as a new screen. `wait={false}` leaves out the first
 *  part, for the PIN pad, where digits follow each other quickly. */
export function Arriving({ step, wait = true, ...props }: HTMLAttributes<HTMLDivElement> & { step?: string; wait?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useKeepFocus(ref);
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

/** What a finger at `spot` would press, and how it reads right now. */
function under({ x, y }: Spot) {
  const hit = document.elementFromPoint(x, y);
  const el = hit?.closest<HTMLElement>("button, a, input, select, textarea, label, [role=option]") ?? hit;
  if (!(el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement)) return { el, says: "" };
  // Its numbers may change (a count, a price); it is still the same button.
  const words = (el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\d+/g, "");
  return { el, says: `${words}${el instanceof HTMLButtonElement && el.disabled ? " (off)" : ""}` };
}

const watches = new Set<() => void>();
/** Lets every tap through again. For when the owner did something else since
 *  the last tap (the back button), so the next one cannot be its second half. */
export const freeTaps = () => watches.forEach((free) => free());

/** For a page where any button can leave or move once its work is done (a sheet
 *  closes, a card changes place, "Turn off" becomes "Turn on"). It watches the
 *  spot that was tapped, and each time something else is there, that spot takes
 *  no taps for half a second, and never sooner than `quick` after the tap
 *  itself: on a phone the second tap of an impatient thumb comes up to a second
 *  later, and a sheet that just saved uncovers the menu bar. The rest of the page works at once; so does the same button for as
 *  long as it stays the same (a stepper, "next month"). Scrolling, typing or
 *  tapping elsewhere ends the watch. */
export function useSteadyTaps(quick = 1200) {
  useEffect(() => {
    let frame = 0;
    let later = 0;
    let close = 0; // looked at on every frame until then
    let release = () => {};
    let look: (press?: MouseEvent) => void = () => {};
    const rest = () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(later);
    };
    const end = () => {
      rest();
      look = () => {};
      window.removeEventListener("pointerdown", pressing, true);
    };
    const free = () => {
      end();
      release();
      release = () => {};
    };
    const tapped = (e: MouseEvent) => {
      if (e.detail === 0) return; // the keyboard, or a script
      end();
      const spot = { x: e.clientX, y: e.clientY };
      const at = performance.now();
      // A picked option saves nothing and lies on the next field: half a second is enough there.
      const least = (e.target as Element | null)?.closest?.("[role=option]") ? 0 : quick;
      let was = under(spot);
      close = at + CLOSE_MS;
      window.addEventListener("pointerdown", pressing, true);
      look = (press) => {
        rest();
        const now = under(spot);
        const age = performance.now() - at;
        if (now.el !== was.el || now.says !== was.says) {
          was = now;
          release();
          const ms = Math.max(SETTLE_MS, least - age);
          const stop = holdTaps(window, spot, ms, press);
          const timer = window.setTimeout(stop, ms * 3); // long enough for a slow finger to lift
          release = () => {
            window.clearTimeout(timer);
            stop();
          };
        }
        if (age >= WATCH_MS) end();
        else if (performance.now() < close) frame = requestAnimationFrame(() => look());
        else later = window.setTimeout(() => look(), 100);
      };
      frame = requestAnimationFrame(() => look());
    };
    // What changed since the last look is seen before the press can land on it.
    const pressing = (e: MouseEvent) => {
      close = performance.now() + CLOSE_MS;
      look(e);
    };
    watches.add(free);
    window.addEventListener("click", tapped, true);
    window.addEventListener("keydown", end, true);
    window.addEventListener("wheel", free, { capture: true, passive: true });
    window.addEventListener("touchmove", free, { capture: true, passive: true });
    return () => {
      // What is already watched goes on: the page may be leaving because of it.
      watches.delete(free);
      window.removeEventListener("click", tapped, true);
      window.removeEventListener("keydown", end, true);
      window.removeEventListener("wheel", free, { capture: true });
      window.removeEventListener("touchmove", free, { capture: true });
    };
  }, [quick]);
}
