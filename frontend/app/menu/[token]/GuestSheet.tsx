"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Portal } from "@/components/ui";
import { IconClose } from "@/components/icons";
import { useLang } from "@/lib/i18n";

/** Guest-menu bottom sheet (phone) / centered panel (sm+):
 *  - Portaled to body so transformed ancestors never trap it
 *  - Real swipe-down grab handle on touch devices
 *  - Smooth data-closing exit animation and body scroll lock
 *  - Optional pinned footer & header trailing control (unlike shared ui.tsx Sheet,
 *    which stays untouched so dashboard/POS sheets keep their exact layout). */
export function GuestSheet({
  open,
  onClose,
  title,
  subtitle,
  headerExtra,
  footer,
  busy = false,
  closeLabel,
  zIndexClass = "z-50",
  bodyClassName = "",
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: React.ReactNode;
  headerExtra?: React.ReactNode;
  footer?: React.ReactNode;
  busy?: boolean;
  closeLabel?: string;
  zIndexClass?: string;
  bodyClassName?: string;
  children: React.ReactNode;
}) {
  const { t } = useLang();
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  const busyRef = useRef(busy);
  onCloseRef.current = onClose;
  busyRef.current = busy;

  const [present, setPresent] = useState(open);
  const kept = useRef({ title, subtitle, headerExtra, footer, children, closeLabel, bodyClassName });
  if (open) {
    kept.current = { title, subtitle, headerExtra, footer, children, closeLabel, bodyClassName };
  }

  useEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setPresent(false), calm ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [open]);

  const drag = useRef<{ y: number; at: number; dy: number } | null>(null);
  function dragStart(e: React.PointerEvent) {
    if (busyRef.current || e.pointerType === "mouse" || window.innerWidth >= 640) return;
    if ((e.target as HTMLElement).closest("button, a, input, textarea, select")) return;
    drag.current = { y: e.clientY, at: e.timeStamp, dy: 0 };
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
    d.dy = Math.max(0, e.clientY - d.y);
    panel.style.transition = "none";
    panel.style.transform = `translateY(${d.dy}px)`;
  }
  function dragEnd(e: React.PointerEvent) {
    const d = drag.current;
    const panel = panelRef.current;
    drag.current = null;
    if (!d || !panel) return;
    const speed = d.dy / Math.max(1, e.timeStamp - d.at);
    if (d.dy > 110 || (d.dy > 30 && speed > 0.55)) {
      onCloseRef.current();
      return;
    }
    panel.style.transition = "transform 280ms var(--ease-out)";
    panel.style.transform = "";
  }

  useEffect(() => {
    if (!open) return;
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

  return (
    <Portal>
      <div
        className={`sheet-scrim menu-sheet-scrim ${zIndexClass}`}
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
          className="sheet-panel relative outline-none sm:max-w-lg"
          onClick={(e) => e.stopPropagation()}
        >
          <span
            className="pointer-events-none absolute left-1/2 top-2.5 h-1 w-9 -translate-x-1/2 rounded-full bg-[color:var(--hairline-strong)] sm:hidden"
            aria-hidden
          />
          <div
            className="sheet-grab flex shrink-0 items-start justify-between gap-3 px-5 pb-2.5 pt-5 sm:px-6 sm:pt-5"
            onPointerDown={dragStart}
            onPointerMove={dragMove}
            onPointerUp={dragEnd}
            onPointerCancel={dragEnd}
          >
            <div className="min-w-0 flex-1">
              <h2
                id={titleId}
                className="text-[21px] font-semibold leading-tight tracking-[-0.02em] text-[color:var(--ink)]"
              >
                {snap.title}
              </h2>
              {snap.subtitle && <div className="mt-0.5">{snap.subtitle}</div>}
            </div>
            <div className="-mr-1.5 -mt-0.5 flex shrink-0 items-center gap-1.5">
              {snap.headerExtra}
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                aria-label={snap.closeLabel ?? t("Tutup", "Close")}
                className="icon-btn menu-press h-11 w-11 rounded-full bg-[color:var(--row-hover)] text-[color:var(--ink-soft)] disabled:opacity-40"
              >
                <IconClose className="h-[18px] w-[18px]" />
              </button>
            </div>
          </div>
          <div
            className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 sm:px-6 ${snap.bodyClassName}`}
          >
            {snap.children}
          </div>
          {snap.footer && (
            <div className="hairline-t shrink-0 px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 sm:px-6 sm:pb-5">
              {snap.footer}
            </div>
          )}
        </div>
      </div>
    </Portal>
  );
}
