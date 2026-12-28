"use client";

import { useEffect, useRef, useState } from "react";
import { IconCalendar, IconChevronDown, IconChevronLeft, IconChevronRight } from "@/components/icons";
import { keepTab, Portal } from "@/components/ui";
import { cafeBusinessDay, cafeDay, useCafeClock } from "@/lib/cafe-clock";
import { useLang } from "@/lib/i18n";

const DAY_NAMES_ID = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];
const DAY_NAMES_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS_ID = [
  "Januari", "Februari", "Maret", "April", "Mei", "Juni",
  "Juli", "Agustus", "September", "Oktober", "November", "Desember",
];
const MONTHS_EN = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const parse = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
};
const short = (s: string, months: string[]) => {
  const d = parse(s);
  return `${d.getDate()} ${months[d.getMonth()].slice(0, 3)}`;
};

/** One function for good, so it runs when the years open and not on every draw:
 *  a list swiped by a finger would jump back. */
const showPicked = (el: HTMLElement | null) => el?.querySelector("[aria-pressed=true]")?.scrollIntoView({ block: "center" });

export function DateRangePicker({
  since,
  until,
  onChange,
  className = "",
  single = false,
  variant = "control",
  placeholder,
  max,
  clearable = true,
}: {
  since: string;
  until: string;
  onChange: (since: string, until: string) => void;
  className?: string;
  /** One day rather than a span — form fields like "berlaku sampai". */
  single?: boolean;
  variant?: "control" | "field";
  placeholder?: string;
  /** The last day that can be picked (YYYY-MM-DD): a nota cannot be dated
   *  tomorrow. Later days show but cannot be chosen. */
  max?: string;
  /** false where a day is always needed: then there is nothing to clear. */
  clearable?: boolean;
}) {
  const { isEn, t } = useLang();
  const dayNames = isEn ? DAY_NAMES_EN : DAY_NAMES_ID;
  const months = isEn ? MONTHS_EN : MONTHS_ID;
  const [open, setOpen] = useState(false);
  const monthOf = (day: string) => new Date(parse(day).getFullYear(), parse(day).getMonth(), 1);
  const [month, setMonth] = useState(() => monthOf(since || cafeDay()));
  /** A birthday is hundreds of months back: the title opens the years, then the months. */
  const [view, setView] = useState<"days" | "years" | "months">("days");
  const [pending, setPending] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; above: boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useCafeClock();
  // A filter speaks of business days, a form of the date on the wall.
  const today = single ? cafeDay() : cafeBusinessDay();
  const PANEL_W = 316;
  const PANEL_H = 460;

  const place = () => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const narrow = vw < 480;
    const width = narrow ? Math.min(344, vw - 24) : PANEL_W;
    const below = vh - r.bottom;
    const above = below < PANEL_H + 16 && r.top > below;
    const rawTop = above ? r.top - PANEL_H - 6 : r.bottom + 6;
    setPos({
      left: narrow ? Math.round((vw - width) / 2) : Math.max(12, Math.min(r.left, vw - width - 12)),
      top: Math.max(12, Math.min(rawTop, vh - PANEL_H - 12)),
      width,
      above,
    });
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (
        !panelRef.current?.contains(e.target as Node) &&
        !triggerRef.current?.contains(e.target as Node)
      ) {
        setOpen(false);
        setPending(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setPending(null);
        triggerRef.current?.focus();
      }
      if (panelRef.current) keepTab(e, panelRef.current);
    };
    // The page behind it moved: follow the field. The calendar's own scrolling is not that.
    const onMove = (e: Event) => {
      if (!(e.target instanceof Node && panelRef.current?.contains(e.target))) place();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    // The panel sits at the end of the page: the keyboard has to be taken there.
    const raf = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [open]);

  const shut = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const pick = (day: string) => {
    if (single) {
      onChange(day, day);
      shut();
      return;
    }
    if (!pending) {
      setPending(day);
      onChange(day, "");
      return;
    }
    // Second click closes the range, in whichever order they were clicked.
    const [a, b] = pending <= day ? [pending, day] : [day, pending];
    setPending(null);
    onChange(a, b);
    shut();
  };

  const preset = (days: number) => {
    const end = parse(today);
    const start = parse(today);
    start.setDate(end.getDate() - (days - 1));
    setPending(null);
    setMonth(new Date(start.getFullYear(), start.getMonth(), 1));
    onChange(iso(start), iso(end));
    shut();
  };

  const empty = placeholder ?? (single ? t("Pilih tanggal", "Select date") : t("Semua tanggal", "All dates"));
  const label = single
    ? since
      ? `${parse(since).getDate()} ${months[parse(since).getMonth()]} ${parse(since).getFullYear()}`
      : empty
    : since && until
      ? since === until
        ? short(since, months)
        : `${short(since, months)} – ${short(until, months)}`
      : since
        ? `${short(since, months)} – …`
        : empty;

  // Leading blanks so the 1st lands under its weekday.
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells: (string | null)[] = Array(first.getDay()).fill(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(iso(new Date(month.getFullYear(), month.getMonth(), d)));

  // Newest first: from the last day that may be picked, or a few years on.
  const lastYear = parse(max ?? today).getFullYear() + (max === undefined && single ? 5 : 0);
  const years = Array.from({ length: lastYear - 1929 }, (_, i) => lastYear - i);

  const rangeStart = since;
  const rangeEnd = until || (pending ? pending : "");
  const inRange = (day: string) => rangeStart && rangeEnd && day > rangeStart && day < rangeEnd;
  const isStart = (day: string) => day === rangeStart;
  const isEnd = (day: string) => day === rangeEnd && rangeEnd !== rangeStart;
  const isOnly = (day: string) => day === rangeStart && (!rangeEnd || rangeEnd === rangeStart);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          if (open) {
            setOpen(false);
          } else {
            place();
            setMonth(monthOf(since || cafeDay()));
            setView("days");
            setOpen(true);
          }
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`${
          variant === "field" ? "field cursor-pointer" : "control-field"
        } flex items-center gap-2 text-left ${open ? "control-field-open" : ""} ${className}`}
      >
        <IconCalendar className="h-4 w-4 shrink-0 text-[color:var(--ink-faint)]" aria-hidden />
        <span className={`truncate ${since ? "" : "ink-soft"}`}>{label}</span>
      </button>

      {open && pos && (
        <Portal>
        <div
          ref={panelRef}
          role="dialog"
          aria-label={single ? t("Pilih tanggal", "Select date") : t("Pilih rentang tanggal", "Choose date range")}
          tabIndex={-1}
          className="popover-panel max-h-[calc(100dvh-24px)] overflow-y-auto p-3.5"
          style={{ left: pos.left, top: pos.top, width: pos.width, outline: "none" }}
        >
          <div className="mb-2 flex items-center justify-between">
            <button
              type="button"
              aria-label={t("Bulan sebelumnya", "Previous month")}
              onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
              className="icon-btn h-11 w-11 xl:h-8 xl:w-8"
            >
              <IconChevronLeft className="h-4 w-4" aria-hidden />
            </button>
            <button
              type="button"
              data-month-title
              onClick={() => setView(view === "days" ? "years" : "days")}
              aria-expanded={view !== "days"}
              aria-label={t(
                `${months[month.getMonth()]} ${month.getFullYear()}, pilih tahun`,
                `${months[month.getMonth()]} ${month.getFullYear()}, choose a year`
              )}
              className="flex min-h-[44px] items-center gap-1 rounded-lg px-3 text-sm font-bold xl:min-h-[32px]"
            >
              {months[month.getMonth()]} {month.getFullYear()}
              <IconChevronDown
                className={`h-3.5 w-3.5 text-[color:var(--ink-faint)] transition-transform ${view === "days" ? "" : "rotate-180"}`}
                aria-hidden
              />
            </button>
            <button
              type="button"
              aria-label={t("Bulan berikutnya", "Next month")}
              onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
              className="icon-btn h-11 w-11 xl:h-8 xl:w-8"
            >
              <IconChevronRight className="h-4 w-4" aria-hidden />
            </button>
          </div>
          {/* Always there, so the days stay put between the two taps. */}
          {!single && view === "days" && (
            <p className="ink-soft mb-2 text-center text-[12px] font-medium">
              {pending ? t("Pilih tanggal akhir", "Pick an end date") : t("Pilih tanggal awal", "Pick a start date")}
            </p>
          )}

          {view !== "days" && (
            <div
              key={view}
              className="grid max-h-[268px] grid-cols-3 gap-1 overflow-y-auto"
              ref={showPicked}
            >
              {view === "years"
                ? years.map((y) => (
                    <button
                      key={y}
                      type="button"
                      aria-pressed={y === month.getFullYear()}
                      onClick={() => {
                        setMonth(new Date(y, month.getMonth(), 1));
                        setView("months");
                      }}
                      className="cal-pick tabular-nums"
                    >
                      {y}
                    </button>
                  ))
                : months.map((name, i) => (
                    <button
                      key={name}
                      type="button"
                      aria-pressed={i === month.getMonth()}
                      disabled={max !== undefined && iso(new Date(month.getFullYear(), i, 1)) > max}
                      onClick={() => {
                        setMonth(new Date(month.getFullYear(), i, 1));
                        setView("days");
                      }}
                      className="cal-pick"
                    >
                      {name.slice(0, 3)}
                    </button>
                  ))}
            </div>
          )}

          {view === "days" && <div className="grid grid-cols-7 gap-y-0.5">
            {dayNames.map((d) => (
              <span key={d} className="ink-faint pb-1 text-center text-[12px] font-semibold">
                {d}
              </span>
            ))}
            {cells.map((day, i) =>
              day === null ? (
                <span key={`b${i}`} />
              ) : (
                <span
                  key={day}
                  className={`cal-cell ${inRange(day) ? "cal-cell-in" : ""} ${
                    isStart(day) && rangeEnd && !isOnly(day) ? "cal-cell-start" : ""
                  } ${isEnd(day) ? "cal-cell-end" : ""}`}
                >
                  <button
                    type="button"
                    onClick={() => pick(day)}
                    disabled={max !== undefined && day > max}
                    aria-label={`${parse(day).getDate()} ${months[month.getMonth()]} ${month.getFullYear()}`}
                    aria-current={day === today ? "date" : undefined}
                    aria-pressed={isStart(day) || isEnd(day)}
                    className={`cal-day ${isStart(day) || isEnd(day) ? "cal-day-on" : ""} ${
                      day === today && !isStart(day) && !isEnd(day) ? "cal-day-today" : ""
                    }`}
                  >
                    {parse(day).getDate()}
                  </button>
                </span>
              )
            )}
          </div>}

          <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t pt-3" style={{ borderColor: "var(--hairline)" }}>
            <button type="button" className="chip-btn" onClick={() => preset(1)}>
              {t("Hari ini", "Today")}
            </button>
            {!single && (
              <>
                <button type="button" className="chip-btn" onClick={() => preset(7)}>
                  {t("7 hari", "7 days")}
                </button>
                <button type="button" className="chip-btn" onClick={() => preset(30)}>
                  {t("30 hari", "30 days")}
                </button>
              </>
            )}
            {clearable && (since || until) && (
              <button
                type="button"
                className="chip-btn ml-auto"
                onClick={() => {
                  setPending(null);
                  onChange("", "");
                  shut();
                }}
              >
                {t("Hapus", "Clear")}
              </button>
            )}
          </div>
        </div>
        </Portal>
      )}
    </>
  );
}
