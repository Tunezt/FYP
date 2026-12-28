"use client";

import { DateRangePicker } from "@/components/DateRangePicker";
import { Select, type SelectOption } from "@/components/Select";
import { useLang } from "@/lib/i18n";

export function HistoryFilters({
  options,
  optionLabel,
  value,
  onValue,
  allLabel,
  since,
  until,
  onRange,
  onReset,
  className = "",
}: {
  options?: SelectOption[];
  optionLabel?: string;
  value?: string;
  onValue?: (v: string) => void;
  allLabel?: string;
  since: string;
  until: string;
  onRange: (since: string, until: string) => void;
  onReset: () => void;
  className?: string;
}) {
  const { t } = useLang();
  const active = Boolean(value || since || until);
  const hasOption = Boolean(options && options.length > 0 && onValue);
  const activeRing = "!bg-[color:var(--accent-soft)] !shadow-[0_0_0_1px_var(--accent)]";

  return (
    <div
      className={`${hasOption ? "grid grid-cols-2 sm:flex sm:flex-wrap" : "flex flex-wrap"} items-end gap-2.5 ${className}`}
    >
      {hasOption && options && onValue && (
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-[13px] font-medium">{optionLabel}</span>
          <Select
            options={options}
            value={value ?? ""}
            onChange={onValue}
            placeholder={allLabel ?? t("Semua", "All")}
            ariaLabel={optionLabel}
            className={`w-full sm:w-44 ${value ? activeRing : ""}`}
          />
        </label>
      )}

      <label className={`flex min-w-0 flex-col gap-1.5 ${hasOption ? "" : "w-full sm:w-auto"}`}>
        <span className="text-[13px] font-medium">{t("Tanggal", "Date")}</span>
        <DateRangePicker
          since={since}
          until={until}
          onChange={onRange}
          className={`w-full max-[380px]:!gap-1.5 max-[380px]:!px-3 sm:w-52 ${since || until ? activeRing : ""}`}
        />
      </label>

      {active && (
        <button
          type="button"
          onClick={onReset}
          className={`btn-quiet h-10 px-4 py-0 text-sm ${hasOption ? "max-sm:col-span-2 max-sm:justify-self-start" : ""}`}
        >
          {t("Reset", "Reset")}
        </button>
      )}
    </div>
  );
}
