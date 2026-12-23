"use client";

import { Spark } from "@/components/charts";
import { IconArrowDown, IconArrowUp } from "@/components/icons";
import { useLang } from "@/lib/i18n";

/** One figure in the overview's key-figures strip: label (+ help) → the number
 * → how it moved → a quiet trend line. No card of its own: the strip is one
 * surface divided by hairlines, so three numbers read as one statement about
 * the business rather than three widgets. */
export function StatCard({
  label,
  help,
  value,
  deltaPct,
  deltaLabel,
  deltaEmpty,
  spark,
  footer,
  className = "",
  valueClassName = "",
  hideSparkBelowLg = false,
}: {
  label: React.ReactNode;
  help?: React.ReactNode;
  value: React.ReactNode;
  deltaPct?: number | null;
  deltaLabel?: string;
  /** Neutral line shown when deltaPct is null (e.g. "No sales yet today" at opening time). */
  deltaEmpty?: string;
  spark?: number[];
  footer?: React.ReactNode;
  className?: string;
  valueClassName?: string;
  hideSparkBelowLg?: boolean;
}) {
  const { isEn, t } = useLang();
  // A line with no movement in it (all zero, or one value repeated) draws a
  // flat rule that says nothing; leave the space quiet instead.
  const moves = !!spark && spark.length > 1 && spark.some((v) => v !== spark[0]);
  const noDelta = deltaPct === undefined || deltaPct === null;
  const pctStr =
    deltaPct !== undefined && deltaPct !== null
      ? isEn
        ? Math.abs(deltaPct).toFixed(1)
        : Math.abs(deltaPct).toFixed(1).replace(".", ",")
      : "";
  return (
    <div className={`flex min-h-[88px] min-w-0 flex-col px-4 py-3 md:min-h-[132px] md:px-7 md:py-5 ${className}`}>
      <p className="ink-soft flex items-center gap-1.5 text-[13px] font-medium">
        {label}
        {help}
      </p>
      <div className="mt-1.5 flex items-end justify-between gap-3 md:mt-3 md:gap-4">
        <p className={`figure min-w-0 shrink-0 ${valueClassName || "text-[1.875rem] lg:text-[1.75rem] xl:text-[2.25rem]"}`}>
          {value}
        </p>
        {spark && moves && (
          <div
            className={`h-8 min-w-0 max-w-24 flex-1 ${hideSparkBelowLg ? "hidden xl:block" : "lg:hidden xl:block"}`}
            aria-hidden
          >
            <Spark values={spark} />
          </div>
        )}
      </div>
      <div className="mt-auto pt-2 md:pt-3">
        {deltaPct !== undefined && deltaPct !== null && (
          <p className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[12.5px] sm:text-[13px]">
            <span
              className={`inline-flex items-center gap-0.5 font-semibold tabular-nums ${
                deltaPct >= 0 ? "text-[color:var(--good)]" : "text-[color:var(--bad)]"
              }`}
            >
              {deltaPct >= 0 ? <IconArrowUp className="h-3 w-3" /> : <IconArrowDown className="h-3 w-3" />}
              {pctStr}%
            </span>
            {deltaLabel && <span className="ink-faint">{deltaLabel}</span>}
          </p>
        )}
        {noDelta && (deltaLabel || deltaEmpty) && !footer && (
          <p className="ink-faint text-[12.5px] sm:text-[13px]">
            {deltaEmpty ?? t("Belum ada pembanding", "No comparison yet")}
          </p>
        )}
        {footer}
      </div>
    </div>
  );
}
