"use client";

import { useEffect, useRef, useState } from "react";
import { IconCalendar, IconChevronLeft, IconChevronRight } from "@/components/icons";
import { Portal } from "@/components/ui";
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

export function DateRangePicker({
  since,
  until,
  onChange,
  className = "",
  single = false,
  variant = "control",
  placeholder,
  max,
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
}) {
  const { isEn, t } = useLang();
  const dayNames = isEn ? DAY_NAMES_EN : DAY_NAMES_ID;
  const months = isEn ? MONTHS_EN : MONTHS_ID;
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => {
    const base = parse(since || cafeDay());
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });
  const [pending, setPending] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; above: boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useCafeClock();
  // A filter speaks of business days, a form of the date on the wall.
  const today = single ? cafeDay() : cafeBusinessDay();
  const PANEL_W = 316;
  const PANEL_H = 400;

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
    };
    const onMove = () => place();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [open]);

  const pick = (day: string) => {
    if (single) {
      onChange(day, day);
      setOpen(false);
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
    setOpen(false);
  };

  const preset = (days: number) => {
    const end = parse(today);
    const start = parse(today);
    start.setDate(end.getDate() - (days - 1));
    setPending(null);
    setMonth(new Date(start.getFullYear(), start.getMonth(), 1));
    onChange(iso(start), iso(end));
    setOpen(false);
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
          aria-label={t("Pilih rentang tanggal", "Choose date range")}
          className="popover-panel max-h-[calc(100dvh-24px)] overflow-y-auto p-3.5"
          style={{ left: pos.left, top: pos.top, width: pos.width }}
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
            <p className="text-sm font-bold">
              {months[month.getMonth()]} {month.getFullYear()}
            </p>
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
          {!single && (
            <p className="ink-soft mb-2 text-center text-[12px] font-medium">
              {pending ? t("Pilih tanggal akhir", "Pick an end date") : t("Pilih tanggal awal", "Pick a start date")}
            </p>
          )}

          <div className="grid grid-cols-7 gap-y-0.5">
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
          </div>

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
            {(since || until) && (
              <button
                type="button"
                className="chip-btn ml-auto"
                onClick={() => {
                  setPending(null);
                  onChange("", "");
                  setOpen(false);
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
