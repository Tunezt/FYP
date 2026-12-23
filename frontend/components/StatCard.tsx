"use client";

import { Spark } from "@/components/charts";
import { useLang } from "@/lib/i18n";

/** How a figure moved, in the words it is compared with. */
export function Delta({ pct, label, empty }: { pct: number | null; label: string; empty?: string }) {
  const { isEn, t } = useLang();
  if (pct === null) return <p className="ov-delta">{empty ?? t("Belum ada pembanding", "No comparison yet")}</p>;
  const size = Math.abs(pct).toFixed(1);
  return (
    <p className="ov-delta">
      <b data-down={pct < 0}>
        {pct < 0 ? "↓" : "↑"} {isEn ? size : size.replace(".", ",")}%
      </b>{" "}
      {label}
    </p>
  );
}

/** One of the overview's key figures, on its own pane: what it is (and the "?"
 * that explains it), the number with the line it travelled, how it moved. */
export function StatCard({
  label,
  help,
  value,
  spark,
  footer,
  order,
  wide = false,
  sparkOnPhone = true,
  ...rest
}: {
  label: React.ReactNode;
  help?: React.ReactNode;
  value: React.ReactNode;
  spark?: number[];
  footer: React.ReactNode;
  /** Its place in the page's entrance. */
  order: number;
  /** Takes the whole row where the figures sit two by two. */
  wide?: boolean;
  sparkOnPhone?: boolean;
} & Omit<React.HTMLAttributes<HTMLElement>, "children">) {
  // A line with no movement in it (all zero, or one value repeated) draws a
  // flat rule that says nothing; leave the space quiet instead.
  const moves = !!spark && spark.length > 1 && spark.some((v) => v !== spark[0]);
  return (
    <article
      className="glass-card pane-in ov-metric"
      data-wide={wide}
      data-spark={sparkOnPhone ? undefined : "wide"}
      style={{ ["--i" as string]: order }}
      {...rest}
    >
      <div className="ov-label">
        {label}
        {help}
      </div>
      <div className="ov-value">
        <p className="ov-number">{value}</p>
        {spark && moves && (
          <div className="ov-spark" aria-hidden>
            <Spark values={spark} />
          </div>
        )}
      </div>
      {footer}
    </article>
  );
}
