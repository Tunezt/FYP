"use client";

import { useMemo, useState } from "react";
import { IconClock, IconClose, IconNote, IconSearch } from "@/components/icons";
import { formatQty } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { clockTime, minutesSince, orderHeading, waitLabel, type KitchenTicket } from "@/lib/pos";
import { ServiceBadge, kitchenHeading } from "./TicketCard";
import styles from "./kitchen.module.css";

type StatusFilter = "all" | "completed" | "reversed";

export function KitchenHistory({
  tickets,
  now,
  onBackToQueue,
}: {
  tickets: KitchenTicket[];
  now: number;
  onBackToQueue: () => void;
}) {
  const { lang, isEn, t } = useLang();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");

  const reversedCount = useMemo(
    () => tickets.filter((tk) => tk.status !== "completed").length,
    [tickets]
  );
  const completedCount = tickets.length - reversedCount;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tickets.filter((tk) => {
      if (filter === "completed" && tk.status !== "completed") return false;
      if (filter === "reversed" && tk.status === "completed") return false;
      if (!q) return true;
      const head = orderHeading(tk, lang);
      const haystack = [
        head.main,
        head.sub ?? "",
        tk.order_no,
        tk.table_label ?? "",
        tk.guest_name ?? "",
        tk.state_by ?? "",
        tk.note ?? "",
        ...tk.lines.flatMap((l) => [l.item_name || l.name, l.size ?? "", l.notes ?? "", ...l.modifiers]),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [tickets, filter, query, lang]);

  if (tickets.length === 0) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center px-4 py-8">
        <div className="w-full max-w-[28rem] text-center">
          <span className={styles.historyEmptyDisc}>
            <IconClock className="h-8 w-8" />
          </span>
          <h1 className="display-voice mt-5 text-[1.75rem] font-semibold leading-tight tracking-[-0.025em]">
            {t("Belum ada yang diserahkan", "Nothing handed over yet")}
          </h1>
          <p className="ink-soft mt-2 text-base leading-relaxed">
            {t(
              "Pesanan yang sudah diserahkan dalam 12 jam terakhir tercatat di sini untuk pengecekan ulang.",
              "Orders handed over in the last 12 hours appear here for quick lookup."
            )}
          </p>
          <button type="button" onClick={onBackToQueue} className="btn-quiet mt-6 min-h-[3rem] px-5 text-[15px] font-semibold">
            {t("Kembali ke antrean", "Back to queue")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[68rem] pt-1">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <h1 className="text-[1.25rem] font-semibold tracking-[-0.02em]">
            {t("Riwayat 12 jam terakhir", "Last 12 hours")}
          </h1>
          <p className="ink-soft text-sm font-medium tabular-nums">
            {tickets.length} {isEn ? (tickets.length === 1 ? "order" : "orders") : "pesanan"}
            {reversedCount > 0 ? ` · ${reversedCount} ${t("dibatalkan", "cancelled")}` : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {reversedCount > 0 ? (
            <div className="flex items-center gap-1.5" role="group" aria-label={t("Filter status", "Status filter")}>
              {(
                [
                  { id: "all", label: t("Semua", "All"), count: tickets.length },
                  { id: "completed", label: t("Diserahkan", "Handed over"), count: completedCount },
                  { id: "reversed", label: t("Dibatalkan", "Cancelled"), count: reversedCount },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={filter === opt.id}
                  onClick={() => setFilter(opt.id)}
                  className="choice-chip min-h-[2.75rem] px-3.5 tabular-nums"
                >
                  {opt.label} ({opt.count})
                </button>
              ))}
            </div>
          ) : null}

          <div className={styles.historySearchWrap}>
            <label className={styles.historySearchLabel}>
              <IconSearch className="ink-faint pointer-events-none h-4 w-4 shrink-0" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("Cari meja, nomor, atau menu…", "Search table, order, or item…")}
                aria-label={t("Cari pesanan di riwayat", "Search handed-over orders")}
                className={`${styles.historySearchInput} ${query ? "" : "pr-3.5"}`}
              />
            </label>
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label={t("Hapus pencarian", "Clear search")}
                className={styles.historySearchClear}
              >
                <IconClose className="h-4 w-4" />
              </button>
            ) : null}
          </div>
        </div>
      </div>

      <div className={styles.historyLedger}>
        <div className={`${styles.historyColHead} hairline-b`} aria-hidden>
          <span>{t("Pesanan", "Order")}</span>
          <span>{t("Item & catatan", "Items & notes")}</span>
          <span className="text-right">{t("Diserahkan", "Handed over")}</span>
        </div>

        {filtered.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-base font-semibold">{t("Tidak ada pesanan yang cocok", "No matching orders")}</p>
            <p className="ink-soft mt-1 text-sm">
              {t("Coba nomor pesanan, nomor meja, atau nama menu lain.", "Try another order number, table, or menu item.")}
            </p>
            <button
              type="button"
              onClick={() => {
                setQuery("");
                setFilter("all");
              }}
              className="btn-quiet mt-4 min-h-[2.75rem] px-4 text-sm font-semibold"
            >
              {t("Tampilkan semua", "Show all")}
            </button>
          </div>
        ) : (
          <ul>
            {filtered.map((tk, i) => {
              const head = kitchenHeading(tk, lang);
              const isReversed = tk.status !== "completed";
              const prepMinutes =
                tk.state_since && !isReversed
                  ? Math.max(
                      0,
                      Math.round((new Date(tk.state_since).getTime() - new Date(tk.sold_at).getTime()) / 60000)
                    )
                  : null;
              const agoMinutes = tk.state_since ? minutesSince(tk.state_since, now) : null;

              return (
                <li key={tk.order_id} className={`${styles.historyRow} ${i > 0 ? "hairline-t" : ""}`}>
                  <div className="min-w-0">
                    <p className={`${styles.brandNum} [overflow-wrap:anywhere] text-[1.125rem] font-bold leading-tight tracking-[-0.015em]`}>
                      {head.main}
                    </p>
                    {head.sub ? (
                      <p className={`${styles.cardMeta} mt-0.5 whitespace-nowrap`}>{head.sub}</p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <ServiceBadge orderType={tk.order_type} />
                      {tk.source === "menu" ? <span className={styles.sourceTag}>QR</span> : null}
                      {tk.guest_name ? (
                        <span className="ink-soft min-w-0 text-[13px] font-medium [overflow-wrap:anywhere]">{tk.guest_name}</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="min-w-0 space-y-1.5">
                    {tk.lines.map((l, idx) => {
                      const qtyNum = Number(l.quantity);
                      const multiQty = Number.isFinite(qtyNum) && qtyNum > 1;
                      return (
                        <div key={l.line_id ?? idx} className="flex items-start gap-2.5">
                          <span
                            className={`${styles.historyQty} tabular-nums ${multiQty ? styles.historyQtyMulti : ""}`}
                          >
                            {formatQty(l.quantity, lang)}×
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-[15.5px] font-semibold leading-snug tracking-[-0.01em]">
                              <span>{l.item_name || l.name}</span>
                              {l.size ? <span className={styles.sizeTag}>{l.size}</span> : null}
                            </p>
                            {l.modifiers.length > 0 ? (
                              <p className="ink-soft text-[13.5px] font-medium leading-snug">
                                {l.modifiers.join(" · ")}
                              </p>
                            ) : null}
                            {l.notes ? (
                              <p className={styles.historyNote}>
                                <IconNote className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>{l.notes}</span>
                              </p>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                    {tk.note ? (
                      <p className={styles.historyNote}>
                        <IconNote className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                          <strong className="font-bold">{t("Catatan:", "Note:")}</strong> {tk.note}
                        </span>
                      </p>
                    ) : null}
                    {isReversed && (tk.reversed_by || tk.reversal_reason) ? (
                      <p className={`${styles.historyReversedNote} ${tk.status === "refunded" ? "!text-[color:var(--ink-soft)]" : ""}`}>
                        {[
                          tk.reversed_by ? `${tk.item_only || tk.paid === false ? t("Oleh", "By") : t("Disetujui", "Approved by")} ${tk.reversed_by}` : null,
                          tk.reversal_reason ? `${t("Alasan:", "Reason:")} ${tk.reversal_reason}` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    ) : null}
                  </div>

                  <div className="shrink-0 sm:text-right">
                    {isReversed ? (
                      <span className={`${tk.status === "refunded" ? "pill-quiet" : "pill-bad"} text-xs`}>
                        {tk.status === "refunded" ? t("Dikembalikan", "Refunded") : tk.item_only ? t("Item dibatalkan", "Item voided") : t("Dibatalkan", "Voided")}
                      </span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                        {prepMinutes !== null && prepMinutes < 180 ? (
                          <span className={`${styles.turnaroundPill} tabular-nums`}>
                            {prepMinutes < 1
                              ? t("< 1 mnt", "< 1m")
                              : t(`Selesai ${waitLabel(prepMinutes, lang)}`, `Done in ${waitLabel(prepMinutes, lang)}`)}
                          </span>
                        ) : null}
                        <span className={`${styles.brandNum} text-[1.0625rem] font-bold leading-tight`}>
                          {tk.state_since ? clockTime(tk.state_since, lang) : ""}
                        </span>
                      </div>
                    )}
                    <p className={`${styles.cardMeta} mt-1`}>
                      {agoMinutes !== null
                        ? agoMinutes < 1
                          ? t("baru saja", "just now")
                          : `${waitLabel(agoMinutes, lang)}${t(" lalu", " ago")}`
                        : ""}
                      {tk.state_by ? ` · ${tk.state_by}` : ""}
                    </p>
                    <p className={`${styles.cardMeta} mt-0.5`}>
                      {t("masuk", "in")} {clockTime(tk.sold_at, lang)}
                      {tk.paid === false && !isReversed ? ` · ${t("belum dibayar", "unpaid")}` : ""}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <p className="ink-faint mt-3.5 text-center text-[13px]">
        {t(
          "Menampilkan hingga 30 pesanan terakhir dalam 12 jam. Pesanan yang sudah diserahkan tidak dapat dikembalikan ke antrean.",
          "Showing up to 30 orders from the last 12 hours. Handed-over orders cannot be returned to the queue."
        )}
      </p>
    </div>
  );
}
