"use client";

import { useEffect, useRef, useState } from "react";
import { SlideIndicator } from "@/components/motion";
import { useLang } from "@/lib/i18n";

export type IndexEntry = { id: string; label: string };

/** Which section of a long page is being read, and a way to jump to one.
 * The section in view is the last one whose heading has passed the reading
 * line just below the section scroll margin; a jump scrolls smoothly and lands
 * focus on the section for keyboard and screen-reader users. */
export function useSectionSpy(entries: IndexEntry[]) {
  const [current, setCurrent] = useState(entries[0]?.id ?? "");
  // While a jump is scrolling (or sitting still at a bottom anchor the user
  // explicitly picked), hold the mark steady until the page scrolls elsewhere.
  const jumping = useRef<number | null>(null);
  const pinned = useRef<{ id: string; y: number } | null>(null);

  useEffect(() => {
    let frame = 0;
    const measure = () => {
      frame = 0;
      const scroller = document.scrollingElement ?? document.documentElement;
      const y = scroller.scrollTop;
      if (jumping.current !== null) return;
      if (pinned.current) {
        if (Math.abs(y - pinned.current.y) <= 10) {
          setCurrent(pinned.current.id);
          return;
        }
        pinned.current = null;
      }
      // Sit just below scroll-margin-top (32px on xl desktop, 76px below xl) so
      // compact sections like #menu-qr are not overtaken by the next heading.
      const line = window.innerWidth >= 1280 ? 100 : 140;
      let next = entries[0]?.id ?? "";
      for (const e of entries) {
        const el = document.getElementById(e.id);
        if (el && el.getBoundingClientRect().top <= line) next = e.id;
      }
      // At the foot of the page the last sections cannot climb to the line.
      if (y > 0 && y + window.innerHeight >= scroller.scrollHeight - 4) next = entries[entries.length - 1]?.id ?? next;
      setCurrent(next);
    };
    const schedule = (ev?: Event) => {
      if (ev && ev.target instanceof HTMLElement && ev.target.closest(".shell-scroll, .chip-row")) {
        return;
      }
      if (frame === 0) frame = window.requestAnimationFrame(measure);
    };
    const onHash = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      if (id && entries.some((e) => e.id === id)) {
        const scroller = document.scrollingElement ?? document.documentElement;
        pinned.current = { id, y: scroller.scrollTop };
        setCurrent(id);
      }
    };
    onHash();
    measure();
    // Re-measure when a section expands or collapses (e.g. revealing a QR code
    // or loading staff/printer rows above the current anchor).
    const flow = document.querySelector(".settings-flow") ?? document.body;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => schedule()) : null;
    if (ro && flow) ro.observe(flow);
    // Capture, so a scrolling panel is heard as well as the page itself.
    document.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    window.addEventListener("hashchange", onHash);
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      ro?.disconnect();
      document.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      window.removeEventListener("hashchange", onHash);
    };
  }, [entries]);

  function go(id: string) {
    const el = document.getElementById(id);
    if (!el) return;
    setCurrent(id);
    if (jumping.current !== null) window.clearTimeout(jumping.current);
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" });
    el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
    jumping.current = window.setTimeout(() => {
      jumping.current = null;
      const scroller = document.scrollingElement ?? document.documentElement;
      pinned.current = { id, y: scroller.scrollTop };
    }, calm ? 60 : 650);
  }

  return { current, go };
}

/** A link like /settings#struk: the sections above it are still loading when
 * the browser first scrolls, so the target moves. Keep landing on it until the
 * page settles (about 3 s) or the reader takes over by scrolling. */
export function useHashLanding() {
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (!id) return;
    const stop = () => window.clearInterval(timer);
    const land = () => {
      const el = document.getElementById(id);
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      const want = parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
      if (Math.abs(top - want) > 4) window.scrollBy({ top: top - want, behavior: "auto" });
    };
    const timer = window.setInterval(land, 250);
    const quit = window.setTimeout(stop, 3000);
    const events = ["wheel", "touchstart", "keydown", "mousedown"] as const;
    for (const e of events) window.addEventListener(e, stop, { once: true, passive: true });
    land();
    return () => {
      stop();
      window.clearTimeout(quit);
      for (const e of events) window.removeEventListener(e, stop);
    };
  }, []);
}

/** A long page's contents as a row of chips that stays under the thumb on a
 * narrow screen. On a wide one the same list lives in the sidebar
 * (SettingsSubnav). It follows the reading: the section in view is the one
 * marked (one pill that travels), and a tap goes straight there. */
export function SectionIndex({ entries }: { entries: IndexEntry[] }) {
  const { t } = useLang();
  const { current, go } = useSectionSpy(entries);
  const rowRef = useRef<HTMLDivElement>(null);

  // Keep the marked chip in view as the row scrolls past it.
  useEffect(() => {
    const chip = rowRef.current?.querySelector<HTMLElement>(`[data-id="${current}"]`);
    const row = rowRef.current;
    if (!chip || !row) return;
    const left = chip.offsetLeft - row.clientWidth / 2 + chip.clientWidth / 2;
    row.scrollTo({ left, behavior: "smooth" });
  }, [current]);

  return (
    <nav aria-label={t("Isi halaman", "Page sections")}>
      <div ref={rowRef} className="chip-row has-slide flex gap-1.5 overflow-x-auto">
        <SlideIndicator className="index-chip-mark" watch={current} />
        {entries.map((e) => (
          <a
            key={e.id}
            href={`#${e.id}`}
            data-id={e.id}
            data-slide-active={e.id === current}
            aria-current={e.id === current ? "location" : undefined}
            onClick={(ev) => {
              ev.preventDefault();
              go(e.id);
            }}
            className="index-chip"
          >
            {e.label}
          </a>
        ))}
      </div>
    </nav>
  );
}
