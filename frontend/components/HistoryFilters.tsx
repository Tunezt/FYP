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

  return (
    <div className={`flex flex-wrap items-end gap-2.5 ${className}`}>
      {options && options.length > 0 && onValue && (
        <label className="flex flex-col gap-1.5">
          <span className="ink-faint text-xs font-semibold">{optionLabel}</span>
          <Select
            options={options}
            value={value ?? ""}
            onChange={onValue}
            placeholder={allLabel ?? t("Semua", "All")}
            ariaLabel={optionLabel}
            className="w-44"
          />
        </label>
      )}

      <label className="flex flex-col gap-1.5">
        <span className="ink-faint text-xs font-semibold">{t("Tanggal", "Date")}</span>
        <DateRangePicker since={since} until={until} onChange={onRange} className="w-52" />
      </label>

      {active && (
        <button type="button" onClick={onReset} className="btn-quiet h-10 px-4 py-0 text-sm">
          {t("Reset", "Reset")}
        </button>
      )}
    </div>
  );
}
