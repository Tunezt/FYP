"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DishPhoto } from "@/components/DishPhoto";
import { copyText } from "@/lib/copy";
import { pasteRupiah } from "@/lib/decimal";
import { useLang } from "@/lib/i18n";
import { askFirst, useBackCloses, useUnsaved } from "@/lib/unsaved";
import { Wordmark } from "@/components/Wordmark";
import { SlideIndicator } from "@/components/motion";
import {
  IconAlert,
  IconBox,
  IconChart,
  IconCheck,
  IconClock,
  IconCopy,
  IconPlugOff,
  IconReceipt,
  IconRefresh,
  IconTag,
  IconWallet,
  IconChevronDown,
  IconChevronRight,
  IconClose,
} from "@/components/icons";

/* Shared primitives. One set of classes, two materials (see globals.css): panes
 * of glass over a sky on the owner's side, flat paper at the counter. */

type SurfaceProps = React.HTMLAttributes<HTMLElement> & { children: React.ReactNode };

/** The standard card. */
export function Glass({ children, className = "", ...rest }: SurfaceProps) {
  return (
    <section className={`glass-card ${className}`} {...rest}>
      {children}
    </section>
  );
}

/** The sky behind the owner's side. */
export function Landscape() {
  return <div className="landscape" aria-hidden />;
}

/** A quieter card: thinner glass, without the lift. */
export function Plate({ children, className = "", ...rest }: SurfaceProps) {
  return (
    <section className={`plate ${className}`} {...rest}>
      {children}
    </section>
  );
}

/** Renders children into <body>, so no transformed, filtered or clipped
 * ancestor can trap a fixed-position layer. Mount-gated for SSR. */
export function Portal({ children }: { children: React.ReactNode }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted ? createPortal(children, document.body) : null;
}

/** Static day header — the first row of a day's group card. */
export function DayHeader({
  label,
  sub,
  meta,
}: {
  label: string;
  sub?: string | null;
  meta?: React.ReactNode;
}) {
  return (
    <div className="day-header">
      <p className="min-w-0 flex-1 truncate text-sm">
        <span className="font-semibold">{label}</span>
        {sub && <span className="ink-faint ml-2">{sub}</span>}
      </p>
      {meta && <p className="ink-soft shrink-0 text-[13px] font-medium tabular-nums">{meta}</p>}
    </div>
  );
}

/** The trailing chevron on an interactive row. Pairs with `.list-row-action`.
 * Decorative: the row is the button, screen readers get its label. */
export function RowChevron({ className = "" }: { className?: string }) {
  return <IconChevronRight className={`row-chevron row-chevron-go h-4 w-4 shrink-0 ${className}`} aria-hidden />;
}

/** A day header that opens and closes its group.
 *
 * History lists are long and the owner nearly always wants the last day or two,
 * so older days stay folded. A folded day is a single tidy line that still
 * answers "how much did we take?"; the whole header is the hit target, and the
 * trailing chevron sits in the same column as the rows' own chevrons. */
export function DayHeaderToggle({
  label,
  sub,
  meta,
  open,
  onToggle,
  count,
  controls,
}: {
  label: string;
  sub?: string | null;
  meta?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  count?: number;
  controls?: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls={controls}
      className="day-header day-header-toggle"
    >
      <span className="min-w-0 flex-1 truncate text-sm">
        <span className="font-semibold">{label}</span>
        {sub && <span className="ink-faint ml-2">{sub}</span>}
      </span>
      {count !== undefined && !meta && (
        <span className="ink-faint shrink-0 text-[13px] tabular-nums">{count}</span>
      )}
      {meta && <span className="ink-soft shrink-0 text-[13px] font-medium tabular-nums">{meta}</span>}
      <IconChevronDown
        className={`row-chevron h-4 w-4 shrink-0 ${open ? "rotate-180" : ""}`}
        aria-hidden
      />
    </button>
  );
}

/** The rows of a long history, inside one pane. The days are rows of that
 * pane, never a stack of boxes. */
export function DayList({
  children,
  className = "",
  busy = false,
}: {
  children: React.ReactNode;
  className?: string;
  busy?: boolean;
}) {
  return (
    <div className={`day-list ${className}`} aria-busy={busy || undefined}>
      {children}
    </div>
  );
}

/** A pane's own title line, with whatever belongs beside it. */
export function PaneHead({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`pane-head ${className}`}>{children}</div>;
}

/** A day (or any group) inside a DayList: its header row, then its rows. */
export function DayGroup({
  label,
  sub,
  meta,
  count,
  open,
  onToggle,
  children,
}: {
  label: string;
  sub?: string | null;
  meta?: React.ReactNode;
  count?: number;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="day">
      <DayHeaderToggle
        label={label}
        sub={sub}
        meta={meta}
        count={count}
        open={open}
        onToggle={onToggle}
        controls={id}
      />
      {/* Opens and closes by animating the grid row (see .fold); `inert`
          keeps a folded day out of the tab order and away from screen readers. */}
      <div className="fold" data-open={open}>
        <ul id={id} className="group-body" inert={!open}>
          {children}
        </ul>
      </div>
    </div>
  );
}

/** Item identity mark: the food photo on its own colour, or a drawn icon when no photo truly shows
 * the item. */
export function ItemIcon({ name, className = "h-10 w-10 rounded-xl" }: { name: string; className?: string }) {
  return <DishPhoto name={name} className={className} />;
}

/** An alert's mark. The picture follows the kind of alert (a box for stock, a receipt for voids), so
 * a sales dip is never drawn as a rising arrow. */
const ALERT_ICONS: Record<string, (p: { className?: string }) => React.ReactNode> = {
  low_stock: IconBox,
  stockout_risk: IconClock,
  anomaly: IconChart,
  margin_drop: IconWallet,
  void_rate: IconReceipt,
  supplier_price: IconTag,
};

/** What the alert is about, always in teal: how serious it is belongs to the
 * badge beside it, so the two never compete. */
export function AlertIcon({ type }: { type: string }) {
  const Icon = ALERT_ICONS[type] ?? IconAlert;
  return (
    <span className="alert-mark" aria-hidden>
      <Icon className="h-5 w-5" />
    </span>
  );
}

export function SeverityBadge({ severity }: { severity: string }) {
  const { isEn } = useLang();
  const label = isEn
    ? severity === "high"
      ? "high"
      : severity === "medium"
        ? "medium"
        : "info"
    : severity === "high"
      ? "penting"
      : severity === "medium"
        ? "sedang"
        : "info";
  const cls = severity === "high" ? "pill-bad" : severity === "medium" ? "pill-warn" : "pill-quiet";
  return <span className={cls}>{label}</span>;
}

/** Empty state: a drawn glyph on the inset material, a title, one line of
 * guidance, and optionally the action that fills it. */
export function EmptyState({
  icon,
  title,
  children,
  action,
  tone = "default",
}: {
  icon: React.ReactNode;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
  tone?: "default" | "good";
}) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center sm:py-12">
      <span
        className="flex h-12 w-12 items-center justify-center rounded-2xl"
        style={
          tone === "good"
            ? { background: "var(--good-bg)", color: "var(--good)" }
            : { background: "var(--surface-inset)", color: "var(--ink-soft)", boxShadow: "inset 0 0 0 1px var(--hairline)" }
        }
        aria-hidden
      >
        {icon}
      </span>
      <p className="mt-3.5 text-[16px] font-semibold tracking-[-0.01em]">{title}</p>
      {children && <p className="ink-soft mt-1.5 max-w-md text-sm leading-relaxed">{children}</p>}
      {action && <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">{action}</div>}
    </div>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div className={`skeleton ${className}`} aria-hidden />;
}

/** Structured list skeleton matching DayGroup / item-row proportions so content
 * arrives with zero layout jump. */
export function ListSkeleton({
  rows = 5,
  withHeader = false,
  bare = false,
  className = "",
}: {
  rows?: number;
  withHeader?: boolean;
  /** Already inside a pane: draw the rows only. */
  bare?: boolean;
  className?: string;
}) {
  const widths = ["w-36", "w-44", "w-32", "w-40", "w-28", "w-36"];
  return (
    <div className={`${bare ? "" : "group-card"} ${className}`} aria-busy="true">
      {withHeader && (
        <div className="day-header">
          <Skeleton className="h-4 w-28 rounded-lg" />
          <Skeleton className="ml-auto h-3.5 w-24 rounded-lg" />
        </div>
      )}
      <ul className={withHeader || bare ? "group-body" : ""}>
        {Array.from({ length: rows }).map((_, i) => (
          <li key={i} className="list-row px-4 md:px-5">
            <Skeleton className="h-10 w-10 shrink-0 rounded-xl" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className={`h-3.5 max-w-full rounded-lg ${widths[i % widths.length]}`} />
              <Skeleton className="h-3 w-24 rounded-lg" />
            </div>
            <Skeleton className="h-6 w-16 shrink-0 rounded-full" />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Shown when a data fetch fails — distinct from the loading skeleton so a dead
 * connection never looks like an endless load. Offers an explicit retry. */
export function ErrorState({
  onRetry,
  title,
  children,
}: {
  onRetry: () => void;
  title?: string;
  children?: React.ReactNode;
}) {
  const { t } = useLang();
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center sm:py-12" role="alert">
      <span
        className="flex h-12 w-12 items-center justify-center rounded-2xl"
        style={{ background: "var(--bad-fill)", color: "var(--on-bad)" }}
        aria-hidden
      >
        <IconPlugOff className="h-6 w-6" />
      </span>
      <p className="mt-3.5 text-[16px] font-semibold tracking-[-0.01em]">
        {title ?? t("Gagal memuat data", "Failed to load data")}
      </p>
      <p className="ink-soft mt-1.5 max-w-md text-sm leading-relaxed">
        {children ??
          t(
            "Data usahamu tetap aman. Sambungan ke server sedang bermasalah — periksa koneksi lalu coba lagi.",
            "Your business data is safe. Having trouble reaching the server — check your connection and try again."
          )}
      </p>
      <button type="button" onClick={onRetry} className="btn-accent mt-5 px-5 py-2.5 text-sm">
        <IconRefresh className="h-4 w-4" />
        {t("Coba lagi", "Try again")}
      </button>
    </div>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  className = "",
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div className={`segmented has-slide ${className}`} role="tablist">
      <SlideIndicator className="segmented-thumb" watch={value} />
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="tab"
          aria-selected={opt.value === value}
          data-slide-active={opt.value === value}
          onClick={() => onChange(opt.value)}
          className="segmented-item flex-1 whitespace-nowrap"
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/** Tab stays inside `el` while it is open; from outside it comes in. */
export function keepTab(e: KeyboardEvent, el: HTMLElement) {
  if (e.key !== "Tab") return;
  const all = [
    ...el.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex='0']"),
  ].filter((x) => !(x as HTMLButtonElement).disabled && x.tabIndex >= 0 && x.getClientRects().length > 0 && !x.closest("[inert]"));
  if (all.length === 0) return;
  const now = document.activeElement as HTMLElement | null;
  const ends = e.shiftKey ? now === all[0] || now === el : now === all[all.length - 1];
  if (now && el.contains(now) && !ends) return;
  e.preventDefault();
  (e.shiftKey ? all[all.length - 1] : all[0]).focus();
}

/** Bottom sheet on phones, centred panel on larger screens.
 *
 * Portaled to <body> (a page's entrance animation or a card's overflow can
 * never trap or clip it), with a pinned header, a body that scrolls on its own,
 * Escape to close, focus moved in on open and returned on close, and the page
 * behind held still. */
export function Sheet({
  open,
  onClose,
  title,
  footer,
  dirty = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Something in it is filled in and not saved: closing it asks first. */
  dirty?: boolean;
  /** Optional sticky footer pinned outside the scroll area so Save buttons are never hidden under the bottom fade. */
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  const { t } = useLang();
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useUnsaved(open && dirty);
  const close = () => (dirty ? askFirst(onClose) : onClose());
  const closeRef = useRef(close);
  closeRef.current = close;
  useBackCloses(open, close);

  // The sheet stays in the page for the length of its exit, showing what it
  // showed when it was told to close.
  const [present, setPresent] = useState(open);
  const kept = useRef({ title, footer, children });
  if (open) kept.current = { title, footer, children };
  useEffect(() => {
    if (open) {
      setPresent(true);
      return;
    }
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setPresent(false), calm ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [open]);

  // The handle on a phone sheet is real: drag the header down to close.
  const drag = useRef<{ y: number; at: number; dy: number } | null>(null);
  function dragStart(e: React.PointerEvent) {
    if (e.pointerType === "mouse" || window.innerWidth >= 640) return;
    if ((e.target as HTMLElement).closest("button, a, input")) return;
    drag.current = { y: e.clientY, at: e.timeStamp, dy: 0 };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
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
    if (d.dy > 120 || (d.dy > 30 && speed > 0.55)) {
      if (dirty) panel.style.transform = ""; // the question comes over it
      closeRef.current(); // leaves from where it was let go
      return;
    }
    panel.style.transition = "transform 280ms var(--ease-out)";
    panel.style.transform = "";
  }

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    // Wait a frame: the panel is portaled in after mount.
    // Unless a field inside already took focus (autoFocus), the panel does.
    const raf = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    });
    const onKey = (e: KeyboardEvent) => {
      // An open popover inside the sheet takes the keys first, and so does a sheet on top of this one.
      if (document.querySelector(".popover-panel, .help-note")) return;
      const front = [...document.querySelectorAll(".sheet-scrim:not([data-closing]) > .sheet-panel")].pop();
      if (!panelRef.current || front !== panelRef.current) return;
      if (e.key === "Escape") closeRef.current();
      keepTab(e, panelRef.current);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      previous?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!open && !present) return null;
  const closing = !open;
  return (
    <Portal>
      <div className="sheet-scrim" data-closing={closing ? "" : undefined} inert={closing} onClick={close}>
        <div
          ref={panelRef}
          className="sheet-panel relative sm:max-w-lg"
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          style={{ outline: "none" }}
        >
          <span
            className="absolute left-1/2 top-2 h-1 w-9 -translate-x-1/2 rounded-full bg-[color:var(--hairline-strong)] sm:hidden"
            aria-hidden
          />
          <div
            className="sheet-grab flex shrink-0 items-center gap-3 px-5 pb-3 pt-6 sm:px-6 sm:pt-5"
            onPointerDown={dragStart}
            onPointerMove={dragMove}
            onPointerUp={dragEnd}
            onPointerCancel={dragEnd}
          >
            <h3
              id={titleId}
              className="min-w-0 flex-1 truncate text-[17px] font-semibold tracking-[-0.012em]"
            >
              {kept.current.title}
            </h3>
            <button
              type="button"
              onClick={close}
              aria-label={t("Tutup", "Close")}
              className="icon-btn h-11 w-11 rounded-full bg-[color:var(--row-hover)] xl:h-8 xl:w-8"
            >
              <IconClose className="h-4 w-4" />
            </button>
          </div>
          <div
            className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-1 sm:px-6 ${
              kept.current.footer ? "pb-8" : "pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:pb-6"
            }`}
          >
            {kept.current.children}
          </div>
          {kept.current.footer && (
            <div className="hairline-t shrink-0 px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 sm:px-6 sm:pb-5">
              {kept.current.footer}
            </div>
          )}
        </div>
      </div>
    </Portal>
  );
}

export function CopyField({ value }: { value: string }) {
  const { t } = useLang();
  const [copied, setCopied] = useState(false);
  const [refused, setRefused] = useState(false);
  return (
    <div className="w-full">
    <button
      type="button"
      onClick={async () => {
        const done = await copyText(value);
        setRefused(!done);
        setCopied(done);
        setTimeout(() => setCopied(false), 1600);
      }}
      className="field flex min-h-[48px] w-full items-center justify-between gap-2.5 py-1.5 pl-4 pr-1.5 text-left"
    >
      {/* w-0: the long text may never decide how wide the page is */}
      <span className="w-0 flex-1 truncate font-mono text-[13px] tabular-nums">{value}</span>
      <span className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full bg-[color:var(--surface)] px-3 py-1.5 text-xs font-semibold text-[color:var(--ink)] shadow-[0_0_0_1px_var(--border)]">
        {copied ? (
          <>
            <IconCheck className="h-3.5 w-3.5 text-[color:var(--good)]" /> {t("Tersalin", "Copied")}
          </>
        ) : (
          <>
            <IconCopy className="h-3.5 w-3.5" /> {t("Salin", "Copy")}
          </>
        )}
      </span>
    </button>
    {refused && (
      <p role="alert" className="mt-2 text-[13px] leading-snug">
        {t("Browser ini tidak bisa menyalin. Tekan lama teks ini, lalu salin sendiri:", "This browser cannot copy. Press and hold this text, then copy it yourself:")}{" "}
        <span className="select-all break-all font-mono">{value}</span>
      </p>
    )}
    </div>
  );
}

/** A rupiah amount typed as digits and shown grouped while it is typed
 * ("150000" reads "150.000" in ID or "150,000" in EN). `value` and `onValue`
 * carry the bare digits. A pasted text that is not taken is told under the box;
 * `wrap` puts something around the box alone. */
export function MoneyInput({
  value,
  onValue,
  maxDigits = 10,
  className = "",
  wrap,
  ...rest
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "inputMode" | "type"> & {
  value: string;
  onValue: (digits: string) => void;
  maxDigits?: number;
  wrap?: (box: React.ReactElement) => React.ReactNode;
}) {
  const { isEn, t } = useLang();
  const noteId = useId();
  const [refused, setRefused] = useState<string | null>(null);
  const [before, setBefore] = useState(value);
  if (value !== before) {
    // Any new amount answers the refused paste: typed, a quick button, or the X.
    setBefore(value);
    setRefused(null);
  }
  const sep = isEn ? "," : ".";
  const ref = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  const clean = value.replace(/\D/g, "");
  const shown = clean ? Number(clean).toLocaleString(isEn ? "en-US" : "id-ID") : "";

  useLayoutEffect(() => {
    const el = ref.current;
    const wanted = caret.current;
    caret.current = null;
    if (!el || wanted === null || document.activeElement !== el) return;
    // Put the caret after the same number of digits it was after.
    let seen = 0;
    let at = 0;
    while (at < shown.length && seen < wanted) {
      if (/\d/.test(shown[at])) seen++;
      at++;
    }
    el.setSelectionRange(at, at);
  });

  // Pasted with a decimal part ("12.500,00"), the bare digits would be a hundred times too much.
  const take = (e: React.SyntheticEvent, text: string) => {
    if (/^\d*$/.test(text) && text.length <= maxDigits) return;
    e.preventDefault();
    const { digits, trouble } = pasteRupiah(text, maxDigits);
    if (digits !== null) onValue(digits);
    const seen = text.trim().replace(/\s+/g, " ");
    const said = seen.length > 20 ? `${seen.slice(0, 20)}…` : seen;
    setRefused(
      trouble === "size"
        ? t(`“${said}” terlalu besar.`, `“${said}” is too large.`)
        : trouble && t(`“${said}” kurang jelas. Tulis angkanya saja, misalnya 12.000.`, `“${said}” is unclear. Type only the number, like 12,000.`)
    );
  };

  const box = (
    <input
      {...rest}
      ref={ref}
      aria-describedby={refused ? noteId : rest["aria-describedby"]}
      inputMode="numeric"
      autoComplete="off"
      className={`tabular-nums ${className}`}
      value={shown}
      onKeyDown={(e) => {
        const el = e.currentTarget;
        const at = el.selectionStart ?? 0;
        if (el.selectionEnd === at) {
          if (e.key === "Backspace" && at > 0 && shown[at - 1] === sep) el.setSelectionRange(at - 1, at - 1);
          if (e.key === "Delete" && shown[at] === sep) el.setSelectionRange(at + 1, at + 1);
        }
        rest.onKeyDown?.(e);
      }}
      onPaste={(e) => {
        rest.onPaste?.(e);
        take(e, e.clipboardData.getData("text"));
      }}
      onDrop={(e) => {
        rest.onDrop?.(e);
        take(e, e.dataTransfer.getData("text"));
      }}
      onChange={(e) => {
        setRefused(null);
        const raw = e.target.value;
        caret.current = raw.slice(0, e.target.selectionStart ?? raw.length).replace(/\D/g, "").length;
        onValue(raw.replace(/\D/g, "").replace(/^0+(?=\d)/, "").slice(0, maxDigits));
      }}
    />
  );
  return (
    <>
      {wrap ? wrap(box) : box}
      {refused && (
        <span id={noteId} role="alert" className="mt-1.5 block text-[13px] leading-snug text-[color:var(--bad)] [overflow-wrap:anywhere]">
          {refused}
        </span>
      )}
    </>
  );
}

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 24-hour time typed as digits ("1930" becomes 19:30). The native time input
 * follows the browser's locale and shows "07:30 PM" on an English Chrome, in
 * an app whose every other time reads 19.30. `onChange` only ever receives a
 * complete, valid "HH:MM" — or "" when the field is cleared. */
export function TimeField({
  value,
  onChange,
  className = "",
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  className?: string;
  ariaLabel?: string;
}) {
  const [text, setText] = useState(value);
  useEffect(() => {
    if (TIME_RE.test(value) || value === "") setText(value.slice(0, 5));
  }, [value]);
  const invalid = text.length === 5 && !TIME_RE.test(text);
  return (
    <input
      className={`field text-center tabular-nums ${className}`}
      inputMode="numeric"
      placeholder="00:00"
      aria-label={ariaLabel}
      aria-invalid={invalid}
      value={text}
      onChange={(e) => {
        const digits = e.target.value.replace(/\D/g, "").slice(0, 4);
        const next = digits.length > 2 ? `${digits.slice(0, 2)}:${digits.slice(2)}` : digits;
        setText(next);
        onChange(next); // also half typed: the form says so instead of dropping it
      }}
    />
  );
}

/** The brand mark: the Poernama signage wordmark for Poernama, or a clean
 * typographic business mark for any other business name (such as English demos). */
export function BrandMark({
  size = "md",
  lit = false,
  className = "",
  name,
  showWordmark,
}: {
  size?: "sm" | "md" | "lg";
  /** At night the sign catches a little starlight. */
  lit?: boolean;
  className?: string;
  name?: string | null;
  showWordmark?: boolean | null;
}) {
  const customBusiness = !!name && showWordmark !== true && name.trim().toLowerCase() !== "poernama";
  if (customBusiness) {
    const textSize = size === "sm" ? "text-[1.25rem]" : size === "lg" ? "text-[1.875rem]" : "text-[1.45rem]";
    return (
      <span
        className={`display-voice inline-block truncate font-semibold tracking-[-0.025em] leading-none ${textSize} ${className}`}
      >
        {name}
      </span>
    );
  }
  const width = size === "sm" ? "w-[176px]" : size === "lg" ? "w-[232px]" : "w-[184px]";
  return <Wordmark className={`${width} ${lit ? "wordmark-lit" : ""} ${className}`} />;
}
