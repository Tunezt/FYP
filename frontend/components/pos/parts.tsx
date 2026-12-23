"use client";

import { useId, useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from "react";
import { IconCheck, IconClose, IconPlus } from "@/components/icons";
import { BrandMark, MoneyInput } from "@/components/ui";
import { FormHint } from "@/components/FormHint";
import { initials } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";

// The pieces every till screen is built from. Their look lives in
// app/pos/pos.css under the same `till-*` names.

/** "MEJA 12" is how a slip shouts it; a screen says "Meja 12". */
export const headingText = (main: string) => main.replace(/^(MEJA|TABLE|PESANAN|ORDER)\b/, (w) => w[0] + w.slice(1).toLowerCase());

/** A table by the name the café gave it. "Meja" is only put in front of a bare
 *  number or code ("Meja 7", "Meja A1"); a table with a name of its own says
 *  just that ("Teras 12"), so the number is never what gets cut. */
export function tableName(label: string, lang: Lang): string {
  const name = label.trim().replace(/^(meja|table)\s*/i, "") || label.trim();
  if (!/\p{L}{3,}/u.test(name)) return `${lang === "en" ? "Table" : "Meja"} ${name}`;
  const calm = name.replace(/\p{Lu}{4,}/gu, (w) => w[0] + w.slice(1).toLowerCase());
  return calm[0].toUpperCase() + calm.slice(1);
}

/** What an open order is called on screen: its table, or its number. */
export function orderTitle(o: { order_type: string; table_label: string | null; order_no: string }, lang: Lang): string {
  if (o.order_type === "dine_in" && o.table_label?.trim()) return tableName(o.table_label, lang);
  return `${lang === "en" ? "Order" : "Pesanan"} ${o.order_no}`;
}

export const IconMinus = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className={className} aria-hidden>
    <path d="M6 12h12" />
  </svg>
);

export const IconDots = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden>
    <circle cx="5.5" cy="12" r="1.75" />
    <circle cx="12" cy="12" r="1.75" />
    <circle cx="18.5" cy="12" r="1.75" />
  </svg>
);

export const IconQr = ({ className = "h-5 w-5" }: { className?: string }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
    <rect x="4" y="4" width="6.5" height="6.5" rx="1.2" />
    <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2" />
    <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2" />
    <path d="M14 14h2v2h-2zM18 14h2M14 18h2M18 18h2v2h-2z" />
  </svg>
);

/** The line under a primary button: what is still missing, red once a tap was
 *  blocked by it. */
export function Hint({ missing, blocked = false, children }: { missing: string | null | false; blocked?: boolean; children?: ReactNode }) {
  return (
    <div className="flex min-h-[1.75rem] items-end justify-center pt-1.5">
      {missing ? (
        <FormHint missing={missing} className={`!mt-0 !text-[14px] font-medium ${blocked ? "!font-semibold !text-[color:var(--bad)]" : ""}`} />
      ) : (
        children && <p className="ink-soft text-center text-[14px] font-medium leading-snug">{children}</p>
      )}
    </div>
  );
}

const SETTLE_MS = 500;
/** A second tap of the same finger lands about here. */
const SAME_SPOT_PX = 60;

type Spot = { x: number; y: number };

/** Lets no taps through on `on` for half a second from now: a quick second tap
 *  was meant for the button that was there before, not for the one that took
 *  its place under the finger. With a `spot`, only taps around it wait. Only
 *  fingers and the mouse do; the keyboard (a click without a press) works right
 *  away. Returns how to stop. */
function holdTaps(on: HTMLElement | Window, spot?: Spot): () => void {
  let since = Infinity;
  let early = false;
  // Counted from when the change is on screen, not from when it was asked for.
  const frame = requestAnimationFrame(() => {
    since = performance.now();
  });
  // The time of the tap itself: on a busy tablet it is handled later.
  const tooSoon = (e: MouseEvent) => !(e.timeStamp - since >= SETTLE_MS) && (!spot || Math.hypot(e.clientX - spot.x, e.clientY - spot.y) <= SAME_SPOT_PX);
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

/** A task that opens over the till: slides in from the right, title on top,
 *  the answer pinned at the bottom under the thumb. */
export function Sheet({
  title,
  sub,
  media,
  onClose,
  children,
  footer,
  z = 50,
  className = "",
}: {
  title: ReactNode;
  sub?: ReactNode;
  media?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  z?: number;
  className?: string;
}) {
  const { t } = useLang();
  const id = useId();
  return (
    <Arriving className="till-scrim" style={{ zIndex: z }} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby={id} className={`till-drawer ${className}`} onClick={(e) => e.stopPropagation()}>
        <header className="flex flex-none items-start gap-4 px-6 pb-4 pt-6 sm:px-8 sm:pt-7 print:hidden">
          {media}
          <div className="min-w-0 flex-1 self-center">
            <h2 id={id} className="text-[28px] font-bold leading-[1.12] tracking-[-0.025em] [overflow-wrap:anywhere]">
              {title}
            </h2>
            {sub && <div className="ink-soft mt-1.5 text-[15px] font-medium leading-snug">{sub}</div>}
          </div>
          <button type="button" onClick={onClose} aria-label={t("Tutup", "Close")} className="till-round">
            <IconClose className="h-5 w-5" />
          </button>
        </header>
        {children}
        {footer && <footer className="flex-none px-6 pb-5 pt-3 sm:px-8 print:hidden">{footer}</footer>}
      </div>
    </Arriving>
  );
}

export function SheetBody({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`till-scroll flex-1 px-6 pb-4 pt-1 sm:px-8 ${className}`}>{children}</div>;
}

export function Tick({ className = "" }: { className?: string }) {
  return (
    <span className={`till-tick ${className}`} aria-hidden>
      <IconCheck className="h-3.5 w-3.5" />
    </span>
  );
}

export function Stepper({
  qty,
  onChange,
  max = Infinity,
  min = 1,
  label,
  less,
  more,
  size,
}: {
  qty: number;
  onChange: (delta: number) => void;
  max?: number;
  min?: number;
  label: string;
  less: string;
  more: string;
  size?: "sm";
}) {
  return (
    <div className="till-stepper" data-size={size} role="group" aria-label={label}>
      <button type="button" onClick={() => onChange(-1)} disabled={qty <= min} aria-label={less}>
        <IconMinus className="h-5 w-5" />
      </button>
      <span className="tabular-nums" aria-live="polite">
        {qty}
      </span>
      <button type="button" onClick={() => onChange(+1)} disabled={qty >= max} aria-label={more}>
        <IconPlus className="h-5 w-5" />
      </button>
    </div>
  );
}

/** Rupiah field: "Rp" sits in the field, the digits are grouped as typed. */
export function MoneyField({
  big = false,
  invalid = false,
  className = "",
  value,
  ...rest
}: React.ComponentProps<typeof MoneyInput> & { big?: boolean; invalid?: boolean }) {
  return (
    <span className="till-money" data-empty={value === "" || undefined}>
      <MoneyInput
        placeholder="0"
        {...rest}
        value={value}
        aria-invalid={invalid || undefined}
        className={`till-field ${big ? "till-field-lg" : ""} ${className}`}
      />
      <span aria-hidden>Rp</span>
    </span>
  );
}

export function Figure({ label, value, strong = false, tone }: { label: ReactNode; value: ReactNode; strong?: boolean; tone?: "good" | "bad" }) {
  return (
    <div className={`flex items-baseline justify-between gap-3 ${strong ? "text-[17px] font-bold" : "text-[15px]"}`}>
      <dt className={strong ? "" : "ink-soft font-medium"}>{label}</dt>
      <dd
        className={`shrink-0 tabular-nums ${strong ? "text-[21px] tracking-[-0.02em]" : "font-semibold"}`}
        style={tone ? { color: `var(--${tone})` } : undefined}
      >
        {value}
      </dd>
    </div>
  );
}

/** Header of a screen the till is locked into until it is answered (Bayar,
 *  Lunas, Struk QR): the brand, the word, and who is taking the money. */
export function StepHeader({ businessName, title, staffName }: { businessName?: string; title: string; staffName?: string }) {
  return (
    <header className="till-headbar">
      <TillBrand name={businessName ?? "Poernama"} />
      <h1 className="min-w-0 truncate pl-3 text-[19px] font-bold tracking-[-0.015em]">{title}</h1>
      {staffName && (
        <span className="ml-auto flex items-center gap-2.5 text-[15px] font-semibold">
          <span className="till-avatar">{initials(staffName)}</span>
          <span className="max-w-[10rem] truncate">{staffName}</span>
        </span>
      )}
    </header>
  );
}

export function TillBrand({ name }: { name: string }) {
  return <BrandMark name={name} showWordmark={name === "Poernama"} size="sm" className="!w-auto max-w-[8.5rem] flex-none min-[1200px]:!w-[9.375rem] min-[1200px]:max-w-[9.375rem]" />;
}

/** The one amount a screen is about, as large as its column allows: a long
 *  figure shrinks to stay on one line instead of wrapping or being cut. */
export function BigFigure({ text, max, className = "" }: { text: string; max: number; className?: string }) {
  return (
    <div style={{ containerType: "inline-size" }}>
      <p className={`till-figure ${className}`} style={{ fontSize: `min(${max}rem, ${(100 / (text.length * 0.53)).toFixed(2)}cqw)` }}>
        {text}
      </p>
    </div>
  );
}
