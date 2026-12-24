"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Portal } from "@/components/ui";
import { IconClose } from "@/components/icons";
import { useLang } from "@/lib/i18n";
import { useBackCloses, useSettle } from "./layers";

/** Height of the bar that takes over once the picture has scrolled away. */
const BAR = 60;

/** A page that comes up from the bottom of the phone (a centred panel on wider
 *  screens): one dish, the bag, the table number.
 *  - Portaled to body so transformed ancestors never trap it
 *  - Pulled down by its header or its picture, it closes
 *  - The phone's back button closes it; a second tap never lands underneath
 *  - Exit animation, body scroll lock, focus put back where it was
 *  - `raised` lifts the footer onto its own layer; the page slides under it
 *  - `hero` replaces the plain header with a picture; `title` then only names
 *    the dialog, and the page writes its own heading. */
export function GuestSheet({
  open,
  onClose,
  title,
  hero,
  footer,
  raised = false,
  busy = false,
  closeLabel,
  zIndexClass = "z-50",
  bodyClassName = "",
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  hero?: React.ReactNode;
  footer?: React.ReactNode;
  raised?: boolean;
  busy?: boolean;
  closeLabel?: string;
  zIndexClass?: string;
  bodyClassName?: string;
  children: React.ReactNode;
}) {
  const { t } = useLang();
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  const busyRef = useRef(busy);
  onCloseRef.current = onClose;
  busyRef.current = busy;

  useBackCloses(open, onClose, busy);
  useSettle(open, false);

  const [present, setPresent] = useState(open);
  const kept = useRef({ title, hero, footer, raised, children, closeLabel, bodyClassName });
  if (open) {
    kept.current = { title, hero, footer, raised, children, closeLabel, bodyClassName };
  }

  // Under a plain head: anything scrolled. Under a picture: the picture is gone.
  const heroRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  // The bar says the name only once the big one has gone under it.
  const [named, setNamed] = useState(false);
  const readScroll = () => {
    const top = scrollRef.current?.scrollTop ?? 0;
    const past = top - (heroRef.current ? heroRef.current.offsetHeight - BAR : 0);
    setScrolled(past > 0);
    setNamed(past > 44);
  };

  useEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setPresent(false), calm ? 0 : 240);
    return () => window.clearTimeout(timer);
  }, [open]);

  const drag = useRef<{ y: number; at: number; dy: number; top: number; inside: boolean } | null>(null);
  function dragStart(e: React.PointerEvent) {
    if (busyRef.current || e.pointerType === "mouse" || window.innerWidth >= 640) return;
    if ((e.target as HTMLElement).closest("button, a, input, textarea, select")) return;
    const inside = scrollRef.current?.contains(e.target as Node) ?? false;
    drag.current = { y: e.clientY, at: e.timeStamp, dy: 0, top: inside ? (scrollRef.current?.scrollTop ?? 0) : 0, inside };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  }
  function dragMove(e: React.PointerEvent) {
    const d = drag.current;
    const panel = panelRef.current;
    if (!d || !panel) return;
    const moved = e.clientY - d.y;
    // The picture lives inside the scrolling part: a finger on it still
    // scrolls the page, and only pulls the page down once it is at the top.
    if (d.inside && scrollRef.current) scrollRef.current.scrollTop = d.top - moved;
    d.dy = Math.max(0, moved - d.top);
    panel.style.transition = "none";
    panel.style.transform = d.dy ? `translateY(${d.dy}px)` : "";
  }
  function dragEnd(e: React.PointerEvent) {
    const d = drag.current;
    const panel = panelRef.current;
    drag.current = null;
    if (!d || !panel) return;
    panel.style.transition = "";
    const speed = d.dy / Math.max(1, e.timeStamp - d.at);
    if (e.type !== "pointercancel" && (d.dy > 110 || (d.dy > 30 && speed > 0.55))) {
      onCloseRef.current();
      return;
    }
    if (d.dy) panel.style.transition = "transform 280ms cubic-bezier(0.22, 1, 0.36, 1)";
    panel.style.transform = "";
  }
  const grab = { onPointerDown: dragStart, onPointerMove: dragMove, onPointerUp: dragEnd, onPointerCancel: dragEnd };

  useEffect(() => {
    if (!open) return;
    readScroll();
    if (panelRef.current) {
      panelRef.current.style.transition = "";
      panelRef.current.style.transform = "";
    }
    const previous = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (panel && !panel.contains(document.activeElement)) {
        panel.focus({ preventScroll: true });
      }
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyRef.current) {
        const dialogs = document.querySelectorAll('[role="dialog"]');
        if (dialogs.length === 0 || dialogs[dialogs.length - 1] === panelRef.current) {
          onCloseRef.current();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      previous?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!open && !present) return null;
  const closing = !open;
  const snap = kept.current;
  const close = (
    <button
      type="button"
      disabled={busy}
      onClick={onClose}
      aria-label={snap.closeLabel ?? t("Tutup", "Close")}
      data-docked={snap.hero && scrolled ? "true" : undefined}
      className={`gm-round gm-press ${snap.hero ? "absolute right-[18px] top-[14px] z-10" : ""}`}
    >
      <IconClose className="h-6 w-6" />
    </button>
  );

  return (
    <Portal>
      <div
        className={`gm-scrim ${zIndexClass}`}
        data-closing={closing ? "" : undefined}
        inert={closing}
        onClick={() => !busy && onClose()}
      >
        <div
          ref={panelRef}
          role={closing ? undefined : "dialog"}
          aria-modal={closing ? undefined : "true"}
          aria-labelledby={titleId}
          tabIndex={-1}
          className="gm-root gm-panel"
          onClick={(e) => e.stopPropagation()}
        >
          {snap.hero ? (
            <>
              <h2 id={titleId} className="sr-only">
                {snap.title}
              </h2>
              <div className="gm-overbar" data-on={scrolled} style={{ height: BAR }} aria-hidden>
                <span className="truncate" data-on={named}>
                  {snap.title}
                </span>
              </div>
              {close}
            </>
          ) : (
            <div className="gm-head" data-scrolled={scrolled} {...grab}>
              <h2 id={titleId}>{snap.title}</h2>
              {close}
            </div>
          )}
          <div ref={scrollRef} onScroll={readScroll} className={`gm-scroll ${snap.bodyClassName}`} data-under={snap.raised}>
            {snap.hero && (
              <div ref={heroRef} className="gm-hero" {...grab}>
                {snap.hero}
              </div>
            )}
            {snap.children}
          </div>
          {snap.footer && <div className="gm-foot" data-raised={snap.raised}>{snap.footer}</div>}
        </div>
      </div>
    </Portal>
  );
}
