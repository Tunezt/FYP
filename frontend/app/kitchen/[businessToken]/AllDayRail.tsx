"use client";

import { IconClose, IconNote } from "@/components/icons";
import { formatQty } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import type { KitchenLine, KitchenTicket } from "@/lib/pos";
import styles from "./kitchen.module.css";

export type AllDayItem = {
  key: string;
  name: string;
  size: string | null;
  totalQty: number;
  hasNotes: boolean;
};

/** Stable grouping key for identical pending menu items (name + size). */
export function allDayKey(line: Pick<KitchenLine, "item_name" | "name" | "size">): string {
  const base = (line.item_name || line.name).trim().toLowerCase();
  const size = (line.size ?? "").trim().toLowerCase();
  return `${base}||${size}`;
}

export function summarizePendingItems(tickets: KitchenTicket[]): {
  items: AllDayItem[];
  totalPortions: number;
} {
  const map = new Map<string, AllDayItem>();
  let totalPortions = 0;

  // Oldest order first, so ties keep queue order (the map keeps first sight).
  for (const tk of byOldest(tickets)) {
    if (tk.state === "ready" || tk.state === "done") continue;
    for (const line of tk.lines) {
      if (line.done) continue;
      const qty = Number(line.quantity);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      totalPortions = Math.round((totalPortions + qty) * 1000) / 1000;
      const key = allDayKey(line);
      const existing = map.get(key);
      const noted = line.modifiers.length > 0 || Boolean(line.notes?.trim());
      if (existing) {
        existing.totalQty = Math.round((existing.totalQty + qty) * 1000) / 1000;
        existing.hasNotes = existing.hasNotes || noted;
      } else {
        map.set(key, {
          key,
          name: (line.item_name || line.name).trim(),
          size: line.size?.trim() || null,
          totalQty: qty,
          hasNotes: noted,
        });
      }
    }
  }

  // Biggest count first, then queue order: the same order in either language.
  const items = [...map.values()].sort((a, b) => b.totalQty - a.totalQty);

  return { items, totalPortions };
}

/** Oldest paid first (the kitchen norm); stable for equal times. */
export function byOldest<T extends { sold_at: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => new Date(a.sold_at).getTime() - new Date(b.sold_at).getTime());
}

export function AllDayRail({
  tickets,
  selectedKey,
  onSelect,
}: {
  tickets: KitchenTicket[];
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}) {
  const { lang, t } = useLang();
  const { items, totalPortions } = summarizePendingItems(tickets);

  return (
    <div className={styles.allDayRail} aria-label={t("Ringkasan item perlu dibuat", "Pending item summary")}>
      <div className="mx-auto flex h-full max-w-[1720px] items-center gap-3 px-3 sm:px-4 xl:px-5">
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[13px] font-semibold tracking-[-0.005em] text-[color:var(--ink-soft)] whitespace-nowrap">
            {t("Perlu dibuat", "To make")}
          </span>
          <span className={`${styles.railCount} tabular-nums`}>{formatQty(totalPortions, lang)}</span>
        </div>

        <span className={styles.railDivider} aria-hidden />

        {items.length === 0 ? (
          <p className="ink-soft truncate text-sm font-medium">
            {t("Semua item selesai dibuat — tunggu serah terima.", "All items made — awaiting handover.")}
          </p>
        ) : (
          <div className="chip-row flex min-w-0 flex-1 items-center gap-2 overflow-x-auto py-1">
            {items.map((item) => {
              const active = selectedKey === item.key;
              const multi = item.totalQty > 1;
              const fullName = item.size ? `${item.name} · ${item.size}` : item.name;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelect(active ? null : item.key)}
                  className={`${styles.allDayChip} ${active ? styles.allDayChipActive : ""}`}
                  title={
                    item.hasNotes
                      ? `${fullName} — ${t("ada catatan atau pilihan khusus di tiket; ketuk untuk sorot", "includes modifiers or notes on tickets; tap to highlight")}`
                      : `${fullName} — ${t("ketuk untuk sorot tiket", "tap to highlight tickets")}`
                  }
                >
                  <span
                    className={`${styles.allDayQty} tabular-nums ${
                      active ? styles.allDayQtyActive : multi ? styles.allDayQtyMulti : ""
                    }`}
                  >
                    {formatQty(item.totalQty, lang)}×
                  </span>
                  <span className="min-w-0 truncate text-[14px] font-semibold tracking-[-0.01em]">
                    {item.name}
                    {item.size ? (
                      <span className={active ? "font-normal opacity-80" : "ink-soft font-medium"}>
                        {" "}· {item.size}
                      </span>
                    ) : null}
                  </span>
                  {item.hasNotes ? (
                    <span role="img" aria-label={t("ada catatan atau pilihan", "has notes or options")}>
                      <IconNote
                        className={`${styles.allDayNoteIcon} ${active ? styles.allDayNoteIconActive : ""}`}
                      />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}

        {selectedKey ? (
          <button
            type="button"
            onClick={() => onSelect(null)}
            className={styles.railClear}
          >
            <IconClose className="h-3.5 w-3.5" />
            <span>{t("Semua", "All")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
