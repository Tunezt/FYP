"use client";

import { useState } from "react";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { daySubLabel, groupByDay, isRecentDayLabel } from "@/lib/dates";
import { useLang } from "@/lib/i18n";
import type { AlertRow, Business } from "@/lib/types";
import { AlertIcon, DayGroup, EmptyState, ErrorState, Glass, ListSkeleton, SeverityBadge } from "@/components/ui";
import { HistoryFilters } from "@/components/HistoryFilters";
import { HelpTip } from "@/components/HelpTip";
import { IconBell, IconCheck, IconShield } from "@/components/icons";

const ALERT_LABEL_ID: Record<string, string> = {
  anomaly: "anomali penjualan",
  low_stock: "stok menipis",
  margin_drop: "margin turun",
  stockout_risk: "stok habis sebelum kiriman",
  void_rate: "pembatalan kasir",
  supplier_price: "harga supplier berubah",
  backup_failed: "backup gagal",
};
const ALERT_LABEL_EN: Record<string, string> = {
  anomaly: "sales anomaly",
  low_stock: "low stock",
  margin_drop: "margin drop",
  stockout_risk: "stockout risk",
  void_rate: "cashier void rate",
  supplier_price: "supplier price change",
  backup_failed: "backup failed",
};

const SEVERITIES_ID = [
  { value: "high", label: "Penting" },
  { value: "medium", label: "Sedang" },
  { value: "low", label: "Ringan" },
];
const SEVERITIES_EN = [
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

export default function AlertsPage() {
  const { lang, isEn, t } = useLang();
  const alertLabels = isEn ? ALERT_LABEL_EN : ALERT_LABEL_ID;
  const severities = isEn ? SEVERITIES_EN : SEVERITIES_ID;
  const [severity, setSeverity] = useState("");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const filterQuery =
    (severity ? `&severity=${severity}` : "") +
    (since ? `&since=${since}` : "") +
    (until ? `&until=${until}` : "");
  const filtered = filterQuery !== "";
  const [openDays, setOpenDays] = useState<Record<string, boolean>>({});
  const alerts = useOwnerData<AlertRow[]>(`/api/alerts?limit=100${filterQuery}`);
  const business = useOwnerData<Business>("/api/business");
  const tz = business.data?.timezone;
  const dayStart = business.data?.day_start_hour ?? 0;
  const mutate = useOwnerMutation();
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [ackError, setAckError] = useState<string | null>(null);

  async function acknowledge(id: string) {
    setAckError(null);
    setLeaving((s) => new Set(s).add(id));
    const folded = new Promise((r) => window.setTimeout(r, 340));
    try {
      await Promise.all([mutate(`/api/alerts/${id}/ack`), folded]);
      alerts.reload();
    } catch {
      setLeaving((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
      setAckError(
        t("Peringatan itu belum tertandai. Coba tekan beres lagi.", "Could not mark alert as done. Please try again.")
      );
    }
  }

  const open = (alerts.data ?? []).filter((a) => !a.is_acknowledged);
  const done = (alerts.data ?? []).filter((a) => a.is_acknowledged);
  const openGroups = groupByDay(open, (a) => new Date(a.created_at), tz, dayStart, lang);
  const dayOpen = (key: string, label: string) => openDays[key] ?? isRecentDayLabel(label);
  const toggleDay = (key: string, label: string) =>
    setOpenDays((o) => ({ ...o, [key]: !(o[key] ?? isRecentDayLabel(label)) }));

  return (
    <div className="animate-fade-up space-y-7">
      <header>
        <h1 className="flex items-center gap-2 page-title">
          {t("Peringatan", "Alerts")}
          <HelpTip title={t("Dari mana peringatan ini?", "Where do these alerts come from?")}>
            {t(
              "Tiap malam sistem membandingkan penjualan & pengeluaran hari itu dengan rata-rata 30 hari (anomali), dan mengecek stok yang bakal habis. Yang penting juga dikirim ke WhatsApp.",
              "Every night the system compares daily sales and expenses against a 30-day baseline, checks margin, void rates, supplier prices, and stockout timelines. High-priority alerts are also sent to WhatsApp."
            )}
          </HelpTip>
        </h1>
        <p className="ink-soft mt-1 text-sm">
          {t(
            "Dihitung otomatis tiap malam — murni dari data kasir & nota, bukan tebakan AI.",
            "Calculated automatically every night — straight from POS and receipt data, never AI guesswork."
          )}
        </p>
      </header>

      <HistoryFilters
        optionLabel={t("Tingkat", "Severity")}
        options={severities}
        value={severity}
        onValue={setSeverity}
        since={since}
        until={until}
        onRange={(a, b) => {
          setSince(a);
          setUntil(b);
        }}
        onReset={() => {
          setSeverity("");
          setSince("");
          setUntil("");
        }}
      />

      {ackError && (
        <p className="notice notice-bad" role="alert">
          {ackError}
        </p>
      )}

      {alerts.loading && !alerts.data ? (
        <ListSkeleton rows={4} withHeader />
      ) : alerts.error && !alerts.data ? (
        <Glass>
          <ErrorState onRetry={alerts.reload} />
        </Glass>
      ) : open.length === 0 && done.length === 0 ? (
        <Glass>
          <EmptyState
            tone={filtered ? "default" : "good"}
            icon={filtered ? <IconBell className="h-5 w-5" /> : <IconShield className="h-5 w-5" />}
            title={filtered ? t("Tidak ada peringatan yang cocok", "No matching alerts") : t("Belum ada peringatan", "No alerts yet")}
            action={
              filtered ? (
                <button
                  type="button"
                  onClick={() => {
                    setSeverity("");
                    setSince("");
                    setUntil("");
                  }}
                  className="btn-quiet px-4 py-2 text-sm"
                >
                  {t("Reset saringan", "Reset filters")}
                </button>
              ) : (
                <span className="pill-good gap-1.5 px-3 py-1">
                  <IconCheck className="h-3.5 w-3.5" />
                  {t("Pemantauan otomatis aktif tiap malam", "Nightly checks active")}
                </span>
              )
            }
          >
            {filtered
              ? t("Coba ubah tanggal atau pilih tingkat lain.", "Try changing the dates or selecting another severity.")
              : t(
                  "Semua berjalan normal. Kalau ada penjualan yang aneh atau stok yang menipis, kabarnya muncul di sini dan dikirim ke WhatsApp.",
                  "Everything looks normal. Unusual sales or low stock warnings will appear here and on WhatsApp."
                )}
          </EmptyState>
        </Glass>
      ) : (
        <div
          className={
            open.length > 0 && done.length > 0
              ? "grid items-start gap-x-6 gap-y-7 min-[1440px]:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]"
              : "max-w-5xl"
          }
        >
          {open.length > 0 && (
            <section className="min-w-0">
              <div className="mb-3 flex items-baseline gap-2">
                <h2 className="section-title">{t("Perlu ditindak", "Needs attention")}</h2>
                <span className="pill-warn tabular-nums">{open.length}</span>
              </div>
              {openGroups.map((group) => (
                <DayGroup
                  key={group.key}
                  label={group.label}
                  sub={daySubLabel(group.date, tz, dayStart, new Date(), lang)}
                  meta={`${group.rows.length} ${t("peringatan", group.rows.length === 1 ? "alert" : "alerts")}`}
                  open={dayOpen(group.key, group.label)}
                  onToggle={() => toggleDay(group.key, group.label)}
                  count={group.rows.length}
                >
                  {group.rows.map((alert) => (
                    <li
                      key={alert.id}
                      className="list-row flex-wrap sm:flex-nowrap"
                      data-leaving={leaving.has(alert.id) || undefined}
                      style={{ ["--row-inset" as string]: "4.25rem" }}
                    >
                      <AlertIcon type={alert.type} severity={alert.severity} />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium">{alert.message}</p>
                        <p className="ink-faint mt-0.5 text-xs">
                          {alertLabels[alert.type] ?? alert.type}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 max-sm:w-full max-sm:justify-between max-sm:pl-[3.25rem]">
                        <SeverityBadge severity={alert.severity} />
                        <button
                          onClick={() => acknowledge(alert.id)}
                          disabled={leaving.has(alert.id)}
                          className="btn-quiet shrink-0 px-3 py-2 text-xs font-semibold"
                          title={t("Tandai sudah dibaca", "Mark as resolved")}
                        >
                          <IconCheck className="h-4 w-4" /> {t("beres", "done")}
                        </button>
                      </div>
                    </li>
                  ))}
                </DayGroup>
              ))}
            </section>
          )}

          {done.length > 0 && (
            <section className="min-w-0">
              <h2 className="mb-3 section-title">{t("Sudah dibaca", "Acknowledged")}</h2>
              <ul className="group-card group-body">
                {done.slice(0, 20).map((alert) => (
                  <li key={alert.id} className="list-row" style={{ ["--row-inset" as string]: "2.75rem" }}>
                    <IconCheck className="ink-faint h-4 w-4 shrink-0" />
                    <p className="ink-soft min-w-0 flex-1 truncate text-sm">{alert.message}</p>
                    <span className="ink-faint shrink-0 text-xs">
                      {new Date(alert.created_at).toLocaleDateString(isEn ? "en-GB" : "id-ID", {
                        day: "numeric",
                        month: "short",
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
