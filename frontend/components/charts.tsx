"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatCompactRupiah, formatRupiah } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import type { PnlMonth, TrendPoint } from "@/lib/types";

/* The product's charts, drawn here rather than by a charting library: one
 * teal series, a hairline grid, and a reading layer that works
 * the same with a mouse, a finger and the arrow keys. Every entrance is a CSS
 * animation on real geometry, so a chart is complete the moment it is in the
 * page and only *arrives* animated (see "Charts" in globals.css). */

function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size] as const;
}

/** Round axis values: 0 / 350rb / 700rb, never 0 / 331.250 / 662.500. */
function niceScale(max: number, steps = 4, min = 0): number[] {
  if (max <= 0 && min >= 0) return [0];
  const raw = Math.max(max, -min) / steps;
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  const top = Math.ceil(Math.max(max, 0) / step) * step;
  const ticks: number[] = [];
  // Below zero only when a day gave back more than it sold.
  for (let i = Math.floor(min / step); i * step <= top + step / 2; i++) ticks.push(i * step);
  return ticks;
}

/** A smooth line through the points that never overshoots them (Hermite with
 * limited tangents, flat at every peak and trough): a day with no sales
 * touches zero, it does not dip under it. With `splitAt`, the path is returned
 * in two parts joined by "|", the second starting at that point. */
function smoothPath(pts: [number, number][], splitAt = -1): string {
  const n = pts.length;
  if (n === 0) return "";
  if (n === 1) return `M${pts[0][0]},${pts[0][1]}`;
  const step = pts.slice(1).map((p, i) => p[1] - pts[i][1]);
  const lean = pts.map((_, i) => {
    const a = step[i - 1];
    const b = step[i];
    if (i === 0) return b;
    if (i === n - 1) return a * 0.68;
    if (a * b <= 0) return 0;
    return Math.sign(b) * Math.min(Math.abs(a + b) / 2, 2 * Math.abs(a), 2 * Math.abs(b));
  });
  const at = (x: number, y: number) => `${x.toFixed(2)},${y.toFixed(2)}`;
  let d = `M${at(...pts[0])}`;
  for (let i = 0; i < n - 1; i++) {
    if (i === splitAt && i > 0) d += `|M${at(...pts[i])}`;
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[i + 1];
    const third = (x1 - x0) / 3;
    d += `C${at(x0 + third, y0 + lean[i] / 3)},${at(x1 - third, y1 - lean[i + 1] / 3)},${at(x1, y1)}`;
  }
  return d;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

// A day without a time: read as UTC and shown as UTC, so no device can turn it
// into the day before.
const dayShort = (iso: string, lang: Lang) =>
  new Date(iso).toLocaleDateString(lang === "en" ? "en-GB" : "id-ID", { day: "numeric", month: "short", timeZone: "UTC" });
const dayFull = (iso: string, lang: Lang) =>
  new Date(iso).toLocaleDateString(lang === "en" ? "en-GB" : "id-ID", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** Average revenue across completed days (excluding the final in-progress day)
 * so an early-morning Rp 0 never drags the reference figure down. */
export function completedAverage(points: TrendPoint[]): number | null {
  if (points.length < 3) return null;
  const completed = points.slice(0, -1);
  return completed.reduce((sum, p) => sum + p.revenue, 0) / completed.length;
}

/** Sales over time. Point at it (or drag a finger, or use the arrow keys) and
 * the nearest day says what it took. The last point is today. */
export function TrendChart({
  points,
  axis = true,
  showAverage = false,
  label,
}: {
  points: TrendPoint[];
  /** Draw the value axis on the left. */
  axis?: boolean;
  /** Draw a dashed reference hairline at the completed-days average. */
  showAverage?: boolean;
  label?: string;
}) {
  const { lang, t } = useLang();
  const [ref, { w, h }] = useSize<HTMLDivElement>();
  const gradient = useId();
  const [active, setActive] = useState<number | null>(null);
  const n = points.length;

  const geo = useMemo(() => {
    if (w === 0 || h === 0 || n === 0) return null;
    const left = axis ? 39 : 16;
    const right = 6;
    const top = 12;
    const bottom = 27;
    const x0 = left + 9;
    const x1 = w - right - 15;
    const yBase = h - bottom;
    const taken = points.map((p) => p.revenue);
    const ticks = niceScale(Math.max(...taken), 3, Math.min(0, ...taken));
    const yMin = ticks[0];
    const ySpan = ticks[ticks.length - 1] - yMin || 1;
    const x = (i: number) => (n === 1 ? (x0 + x1) / 2 : x0 + ((x1 - x0) * i) / (n - 1));
    const y = (v: number) => yBase - ((yBase - top) * (v - yMin)) / ySpan;
    const xy = points.map((p, i) => [x(i), y(p.revenue)] as [number, number]);
    // Today is still being written: the stretch that leads to it is drawn
    // broken, so a quiet morning never reads as a collapse.
    const [line, today = ""] = smoothPath(xy, n - 2).split("|");
    const whole = smoothPath(xy);
    const area = `${whole}L${xy[n - 1][0].toFixed(2)},${y(0)}L${xy[0][0].toFixed(2)},${y(0)}Z`;
    // Average across completed days (excluding the final in-progress day) so an
    // early morning Rp 0 never drags the reference line down.
    const avg = showAverage ? completedAverage(points) : null;
    // As many date labels as fit, counted back from today so today is always named.
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((x1 - x0) / 68))));
    const labels = points.map((_, i) => i).filter((i) => (n - 1 - i) % every === 0);
    return { left, right, top, yBase, x0, x1, ticks, y, xy, line, today, area, labels, avg };
  }, [w, h, n, points, axis, showAverage]);

  // A new period is a new drawing: forget where the pointer was. The first
  // one waits for its pane to arrive.
  const identity = `${n}:${points[0]?.date ?? ""}`;
  const opened = useRef(identity);
  useEffect(() => setActive(null), [identity]);
  // Where the note stands: over its point, or under it near the top edge.
  const noteRef = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState({ w: 120, h: 62 });
  useLayoutEffect(() => {
    if (active !== null && noteRef.current)
      setNote({ w: noteRef.current.offsetWidth, h: noteRef.current.offsetHeight });
  }, [active]);

  function nearest(clientX: number): number {
    if (!geo || !ref.current) return 0;
    const px = clientX - ref.current.getBoundingClientRect().left;
    if (n === 1) return 0;
    return clamp(Math.round(((px - geo.x0) / (geo.x1 - geo.x0)) * (n - 1)), 0, n - 1);
  }

  function onKey(e: React.KeyboardEvent) {
    const at = active ?? n - 1;
    const next =
      e.key === "ArrowLeft" ? at - 1 : e.key === "ArrowRight" ? at + 1 : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : null;
    if (e.key === "Escape") setActive(null);
    if (next === null) return;
    e.preventDefault();
    setActive(clamp(next, 0, n - 1));
  }

  const point = active !== null ? points[active] : null;
  const at = active !== null && geo ? geo.xy[active] : null;
  const last = geo ? geo.xy[n - 1] : null;

  return (
    <div
      ref={ref}
      className="chart relative h-full w-full touch-pan-y select-none"
      role="group"
      aria-label={label ?? t("Grafik penjualan per hari", "Daily sales chart")}
      tabIndex={0}
      onKeyDown={onKey}
      onFocus={(e) => e.target === e.currentTarget && e.currentTarget.matches(":focus-visible") && setActive(n - 1)}
      onBlur={() => setActive(null)}
      onPointerMove={(e) => setActive(nearest(e.clientX))}
      onPointerDown={(e) => setActive(nearest(e.clientX))}
      // A finger lifts to look: its note stays until a touch elsewhere (blur) or a scroll.
      onPointerLeave={(e) => e.pointerType !== "touch" && setActive(null)}
      onPointerCancel={() => setActive(null)}
    >
      {geo && (
        <svg width={w} height={h} className="absolute inset-0 overflow-visible" aria-hidden>
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity={0.27} />
              <stop offset="100%" stopColor="currentColor" stopOpacity={0.01} />
            </linearGradient>
          </defs>

          {geo.ticks.map((tick) => (
            <g key={tick}>
              <line x1={geo.left} x2={w - geo.right} y1={geo.y(tick)} y2={geo.y(tick)} className="chart-grid" />
              {axis && (
                <text x={geo.left - 9} y={geo.y(tick)} dy="0.32em" textAnchor="end" className="chart-tick">
                  {formatCompactRupiah(tick, lang)}
                </text>
              )}
            </g>
          ))}
          {geo.avg !== null && geo.avg > 0 && (
            <line x1={geo.left} x2={w - geo.right} y1={geo.y(geo.avg)} y2={geo.y(geo.avg)} className="chart-avg" />
          )}
          {geo.labels.map((i) => (
            <text key={points[i].date} x={geo.xy[i][0]} y={h - 4} textAnchor="middle" className="chart-tick">
              {dayShort(points[i].date, lang)}
            </text>
          ))}

          {/* Keyed on the period, so choosing another one draws a new line. */}
          <g key={identity} className="chart-series" data-first={identity === opened.current}>
            {n > 1 && <path d={geo.area} fill={`url(#${gradient})`} />}
            {n > 1 && <path d={geo.line} className="chart-line" />}
            {geo.today && <path d={geo.today} className="chart-line-today" />}
            {last && <Dot x={last[0]} y={last[1]} />}
          </g>

          {at && (
            <>
              <path d={`M${at[0]} 10V${geo.yBase}`} className="chart-cursor" />
              <Dot x={at[0]} y={at[1]} />
            </>
          )}
        </svg>
      )}

      {geo && point && at && (
        <div
          ref={noteRef}
          className="chart-note chart-tip-float"
          role="status"
          style={{
            left: clamp(at[0] - note.w / 2, 0, Math.max(0, w - note.w)),
            top: at[1] < note.h + 16 ? at[1] + 15 : at[1] - note.h - 15,
          }}
        >
          {dayFull(point.date, lang)}
          <b>{formatRupiah(point.revenue, lang)}</b>
          <span className="quiet">
            {point.transactions} {t("transaksi", point.transactions === 1 ? "transaction" : "transactions")}
          </span>
          {!!point.refunds_earlier && (
            <span className="quiet block">
              {t("Dikurangi refund hari lain", "Less refunds from other days")} {formatRupiah(point.refunds_earlier, lang)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** A day on the line: a solid point in a soft ring. */
function Dot({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <circle r={12} className="chart-dot-halo" />
      <circle r={5} className="chart-dot" />
    </g>
  );
}

const MONTHS_ID = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG_ID = [
  "Januari", "Februari", "Maret", "April", "Mei", "Juni",
  "Juli", "Agustus", "September", "Oktober", "November", "Desember",
];
const MONTHS_LONG_EN = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const monthIndex = (ym: string) => Number(ym.slice(5)) - 1;

/** A column with a rounded cap and a square foot, standing on the baseline. */
function column(x: number, yBase: number, width: number, height: number): string {
  const r = Math.min(4, height, width / 2);
  const top = yBase - height;
  return `M${x},${yBase}V${top + r}Q${x},${top} ${x + r},${top}H${x + width - r}Q${x + width},${top} ${x + width},${top + r}V${yBase}Z`;
}

/** Money in beside money out, month by month, with what was left written
 * under each pair. Point at a month (or arrow to it) for the three figures. */
export function PnlBars({ months, axis = true }: { months: PnlMonth[]; axis?: boolean }) {
  const { lang, isEn, t } = useLang();
  const monthsShort = isEn ? MONTHS_EN : MONTHS_ID;
  const monthsLong = isEn ? MONTHS_LONG_EN : MONTHS_LONG_ID;
  const [ref, { w, h }] = useSize<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const n = months.length;

  const geo = useMemo(() => {
    if (w === 0 || h === 0 || n === 0) return null;
    const left = axis ? 44 : 0;
    const plotW = Math.max(1, w - left);
    const top = 12;
    const bottom = 52;
    const yBase = h - bottom;
    const band = plotW / n;
    const bar = Math.min(24, Math.max(7, band / 4.6));
    const ticks = niceScale(Math.max(1, ...months.map((m) => Math.max(m.revenue, m.expenses))), 3);
    const yMax = ticks[ticks.length - 1];
    const height = (v: number) => Math.max(0, ((yBase - top) * v) / yMax);
    const centre = (i: number) => left + band * i + band / 2;
    return { left, top, yBase, band, bar, ticks, yMax, height, centre };
  }, [w, h, n, months, axis]);

  function onKey(e: React.KeyboardEvent) {
    const at = active ?? n - 1;
    const next = e.key === "ArrowLeft" ? at - 1 : e.key === "ArrowRight" ? at + 1 : null;
    if (e.key === "Escape") setActive(null);
    if (next === null) return;
    e.preventDefault();
    setActive(clamp(next, 0, n - 1));
  }

  const month = active !== null ? months[active] : null;

  return (
    <div
      ref={ref}
      className="chart relative h-full w-full touch-pan-y select-none"
      role="group"
      aria-label={t("Grafik untung dan rugi per bulan", "Monthly profit and loss chart")}
      tabIndex={0}
      onKeyDown={onKey}
      onFocus={(e) => e.target === e.currentTarget && e.currentTarget.matches(":focus-visible") && setActive(n - 1)}
      onBlur={() => setActive(null)}
      onPointerMove={(e) => {
        if (!geo || !ref.current) return;
        const px = e.clientX - ref.current.getBoundingClientRect().left - geo.left;
        setActive(clamp(Math.floor(px / geo.band), 0, n - 1));
      }}
      onPointerLeave={(e) => e.pointerType !== "touch" && setActive(null)}
      onPointerCancel={() => setActive(null)}
    >
      {geo && (
        <svg width={w} height={h} className="absolute inset-0" aria-hidden>
          {geo.ticks.map((tick) => {
            const y = geo.yBase - geo.height(tick);
            return (
              <g key={tick}>
                <line x1={geo.left} x2={w} y1={y} y2={y} className="chart-grid" />
                {axis && (
                  <text x={geo.left - 8} y={y} dy="0.32em" textAnchor="end" className="chart-tick">
                    {formatCompactRupiah(tick, lang)}
                  </text>
                )}
              </g>
            );
          })}
          {active !== null && (
            <rect
              x={geo.centre(active) - Math.min(geo.band, 96) / 2}
              y={geo.top - 6}
              width={Math.min(geo.band, 96)}
              height={geo.yBase - geo.top + 6}
              rx={10}
              className="chart-band"
            />
          )}
          {months.map((m, i) => {
            const cx = geo.centre(i);
            const delay = { animationDelay: `${i * 55}ms` };
            const empty = m.revenue === 0 && m.expenses === 0;
            return (
              <g key={m.month} data-dim={active !== null && active !== i} className="chart-month">
                {empty ? (
                  <rect
                    x={cx - geo.bar}
                    y={geo.yBase - 2}
                    width={geo.bar * 2}
                    height={2}
                    rx={1}
                    className="chart-stub"
                  />
                ) : (
                  <>
                    <path
                      d={column(cx - geo.bar - 1, geo.yBase, geo.bar, geo.height(m.revenue))}
                      className="chart-bar chart-bar-in"
                      style={delay}
                    />
                    <path
                      d={column(cx + 1, geo.yBase, geo.bar, geo.height(m.expenses))}
                      className="chart-bar chart-bar-out"
                      style={{ animationDelay: `${i * 55 + 90}ms` }}
                    />
                  </>
                )}
                <text x={cx} y={geo.yBase + 22} textAnchor="middle" className="chart-tick chart-tick-lg">
                  {monthsShort[monthIndex(m.month)] ?? m.month}
                </text>
                <text
                  x={cx}
                  y={geo.yBase + 42}
                  textAnchor="middle"
                  className={`chart-net ${empty ? "chart-net-zero" : m.net >= 0 ? "chart-net-up" : "chart-net-down"}`}
                >
                  {empty
                    ? "—"
                    : `${m.net >= 0 ? "+" : "−"}${formatCompactRupiah(Math.abs(m.net), lang)}`}
                </text>
              </g>
            );
          })}
        </svg>
      )}

      {geo && month && active !== null && (
        <div
          className="chart-note chart-tip-float min-w-[11.5rem]"
          role="status"
          // Beside the month it describes, clamped so it never leaves the card on narrow phones.
          style={{
            transform: `translate(${clamp(
              geo.centre(active) > w / 2
                ? geo.centre(active) - geo.bar - 14 - 188
                : geo.centre(active) + geo.bar + 14,
              8,
              Math.max(8, w - 196)
            )}px, ${geo.top}px)`,
          }}
        >
          <p className="quiet">
            {monthsLong[monthIndex(month.month)] ?? month.month} {month.month.slice(0, 4)}
          </p>
          <dl className="mt-1 space-y-0.5">
            <div className="flex items-center justify-between gap-4">
              <dt className="quiet flex items-center gap-1.5">
                <span className="chart-key chart-key-in" aria-hidden />
                {t("Masuk", "Revenue")}
              </dt>
              <dd className="font-semibold tabular-nums">{formatRupiah(month.revenue, lang)}</dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="quiet flex items-center gap-1.5">
                <span className="chart-key chart-key-out" aria-hidden />
                {t("Keluar", "Expenses")}
              </dt>
              <dd className="font-semibold tabular-nums">{formatRupiah(month.expenses, lang)}</dd>
            </div>
            <div className="mt-1 border-t border-white/20 flex items-center justify-between gap-4 pt-1">
              <dt className="quiet">{month.net >= 0 ? t("Untung", "Profit") : t("Rugi", "Loss")}</dt>
              <dd className="text-sm font-semibold tabular-nums">{formatRupiah(Math.abs(month.net), lang)}</dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}

/** The quiet line beside a key figure: which way the last stretch went. */
export function Spark({ values }: { values: number[] }) {
  const W = 96;
  const H = 32;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const xy = values.map(
    (v, i) => [3 + ((W - 8) * i) / (values.length - 1), H - 4 - ((H - 8) * (v - lo)) / span] as [number, number]
  );
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMaxYMid meet" className="spark h-full w-full" aria-hidden>
      <path d={smoothPath(xy)} pathLength={1} />
    </svg>
  );
}
