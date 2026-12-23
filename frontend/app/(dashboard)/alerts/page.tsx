"use client";

import { useState } from "react";
import Link from "next/link";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { daySubLabel, groupByDay, isRecentDayLabel } from "@/lib/dates";
import { useLang } from "@/lib/i18n";
import type { AlertRow, Business } from "@/lib/types";
import { AlertIcon, DayGroup, EmptyState, ErrorState, Glass, ListSkeleton, SeverityBadge } from "@/components/ui";
import { HistoryFilters } from "@/components/HistoryFilters";
import { HelpTip } from "@/components/HelpTip";
import { PageTitle } from "@/components/motion";
import { IconBell, IconCheck, IconChevronRight, IconShield } from "@/components/icons";

function alertAction(type: string, isEn: boolean): { href: string; label: string } | null {
  if (type === "low_stock" || type === "stockout_risk") {
    return { href: "/inventory", label: isEn ? "View stock" : "Cek stok" };
  }
  if (type === "supplier_price") {
    return { href: "/money", label: isEn ? "View costs & receipts" : "Cek nota & biaya" };
  }
  if (type === "anomaly" || type === "void_rate") {
    return { href: "/sales", label: isEn ? "View sales" : "Cek penjualan" };
  }
  if (type === "margin_drop") {
    return { href: "/money", label: isEn ? "View finances" : "Cek keuangan" };
  }
  return null;
}

function formatAlertText(message: string, isEn: boolean): string {
  const nbsp = message.replace(/Rp\s+/g, "Rp\u00A0");
  if (isEn) return nbsp;
  return nbsp.replace(/(\d+)\.(\d{1,2})(?!\d)/g, "$1,$2");
}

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
  { value: "low", label: "Info" },
];
const SEVERITIES_EN = [
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Info" },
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
  const [expandedDone, setExpandedDone] = useState<Set<string>>(new Set());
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
  const hasHigh = open.some((a) => a.severity === "high");
  const sevCounts = [
    { key: "high", count: open.filter((a) => a.severity === "high").length, label: t("penting", "high") },
    { key: "medium", count: open.filter((a) => a.severity === "medium").length, label: t("sedang", "medium") },
    { key: "low", count: open.filter((a) => a.severity === "low").length, label: t("info", "info") },
  ].filter((s) => s.count > 0);
  const openGroups = groupByDay(open, (a) => new Date(a.created_at), tz, dayStart, lang);
  const dayOpen = (key: string, label: string) => openDays[key] ?? isRecentDayLabel(label);
  const toggleDay = (key: string, label: string) =>
    setOpenDays((o) => ({ ...o, [key]: !(o[key] ?? isRecentDayLabel(label)) }));

  return (
    <div className="animate-fade-up space-y-7">
      <header className="page-head !block">
        <div className="flex items-center gap-1.5">
          <PageTitle>{t("Peringatan", "Alerts")}</PageTitle>
          <HelpTip title={t("Dari mana peringatan ini?", "Where do these alerts come from?")}>
            {t(
              "Tiap malam sistem membandingkan penjualan & pengeluaran hari itu dengan rata-rata 30 hari (anomali), dan mengecek stok yang bakal habis. Yang penting juga dikirim ke WhatsApp.",
              "Every night the system compares daily sales and expenses against a 30-day baseline, checks margin, void rates, supplier prices, and stockout timelines. High-priority alerts are also sent to WhatsApp."
            )}
          </HelpTip>
        </div>
        <p className="ink-soft mt-[7px] text-sm">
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
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <h2 className="section-title">{t("Perlu ditindak", "Needs attention")}</h2>
                <span className={`tabular-nums ${hasHigh ? "pill-bad" : "pill-warn"}`}>{open.length}</span>
                {sevCounts.length > 1 && (
                  <span className="ink-faint text-xs tabular-nums">
                    {sevCounts.map((s) => `${s.count} ${s.label}`).join(" · ")}
                  </span>
                )}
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
                  {group.rows.map((alert) => {
                    const action = alertAction(alert.type, isEn);
                    return (
                      <li
                        key={alert.id}
                        className="list-row flex-wrap sm:flex-nowrap"
                        data-leaving={leaving.has(alert.id) || undefined}
                        style={{ ["--row-inset" as string]: "4.25rem" }}
                      >
                        <AlertIcon type={alert.type} />
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium leading-snug">{formatAlertText(alert.message, isEn)}</p>
                          <p className="ink-faint mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                            <span>{alertLabels[alert.type] ?? alert.type}</span>
                            {action && (
                              <>
                                <span aria-hidden>·</span>
                                <Link
                                  href={action.href}
                                  className="inline-flex min-h-[44px] -my-3 -mx-1.5 items-center gap-0.5 px-1.5 font-semibold text-[color:var(--accent)] hover:underline xl:my-0 xl:mx-0 xl:min-h-0 xl:px-0"
                                >
                                  {action.label}
                                  <IconChevronRight className="h-3 w-3" aria-hidden />
                                </Link>
                              </>
                            )}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2 max-sm:w-full max-sm:justify-between max-sm:pl-[3.25rem]">
                          <SeverityBadge severity={alert.severity} />
                          <button
                            onClick={() => acknowledge(alert.id)}
                            disabled={leaving.has(alert.id)}
                            className="btn-quiet min-h-[44px] shrink-0 px-3.5 py-2 text-xs font-semibold xl:min-h-[34px] xl:px-3"
                            title={t("Tandai sudah dibaca", "Mark as resolved")}
                          >
                            <IconCheck className="h-4 w-4" /> {t("beres", "done")}
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </DayGroup>
              ))}
            </section>
          )}

          {done.length > 0 && (
            <section className="min-w-0">
              <div className="mb-3 flex items-center gap-2">
                <h2 className="section-title">{t("Sudah dibaca", "Acknowledged")}</h2>
                <span className="pill-quiet tabular-nums">{done.length}</span>
              </div>
              <ul className="group-card group-body">
                {done.slice(0, 20).map((alert) => {
                  const expanded = expandedDone.has(alert.id);
                  return (
                    <li key={alert.id}>
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() =>
                          setExpandedDone((prev) => {
                            const next = new Set(prev);
                            if (next.has(alert.id)) next.delete(alert.id);
                            else next.add(alert.id);
                            return next;
                          })
                        }
                        className="list-row list-row-action min-h-[44px] items-start text-left"
                        style={{ ["--row-inset" as string]: "2.75rem" }}
                      >
                        <IconCheck className="ink-faint mt-0.5 h-4 w-4 shrink-0" />
                        <div className="min-w-0 flex-1">
                          <p className={`ink-soft text-sm leading-snug ${expanded ? "" : "truncate"}`}>
                            {formatAlertText(alert.message, isEn)}
                          </p>
                          {expanded && (
                            <p className="ink-faint mt-1 text-xs">{alertLabels[alert.type] ?? alert.type}</p>
                          )}
                        </div>
                        <span className="ink-faint mt-0.5 shrink-0 text-xs tabular-nums">
                          {new Date(alert.created_at).toLocaleDateString(isEn ? "en-GB" : "id-ID", {
                            day: "numeric",
                            month: "short",
                          })}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
