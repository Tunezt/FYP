"use client";

import { useState } from "react";
import Link from "next/link";
import { useOwnerData } from "@/lib/hooks";
import { formatCompactRupiah, formatQty } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import { runsOutBeforeDelivery, type AlertRow, type InventoryItem, type Overview, type PnlMonth, type StaffMember, type TrendPoint } from "@/lib/types";
import { AlertIcon, EmptyState, ErrorState, Glass, ItemIcon, RowChevron, Segmented, SeverityBadge, Skeleton } from "@/components/ui";
import {
  IconArrowDown,
  IconArrowUp,
  IconArrowUpRight,
  IconBell,
  IconChart,
  IconChevronRight,
  IconGear,
  IconLeaf,
  IconPlus,
} from "@/components/icons";
import { HelpTip } from "@/components/HelpTip";
import { OnboardingTour } from "@/components/OnboardingTour";
import { StatCard } from "@/components/StatCard";
import { Figure, MoonPhase } from "@/components/motion";
import { completedAverage, TrendChart } from "@/components/charts";

const PERIODS_ID = [
  { value: "today", label: "Hari Ini", days: 1, prior: "kemarin" },
  { value: "week", label: "7 Hari", days: 7, prior: "7 hari sebelumnya" },
  { value: "month", label: "30 Hari", days: 30, prior: "30 hari sebelumnya" },
  { value: "year", label: "365 Hari", days: 365, prior: "365 hari sebelumnya" },
] as const;
const PERIODS_EN = [
  { value: "today", label: "Today", days: 1, prior: "yesterday" },
  { value: "week", label: "7 Days", days: 7, prior: "previous 7 days" },
  { value: "month", label: "30 Days", days: 30, prior: "previous 30 days" },
  { value: "year", label: "365 Days", days: 365, prior: "previous 365 days" },
] as const;
type PeriodValue = (typeof PERIODS_ID)[number]["value"];

function stockPill(item: InventoryItem, lang: Lang): { text: string; cls: string } {
  const stock = Number(item.current_stock);
  if (stock <= 0) return { text: `0 ${item.unit}`, cls: "pill-bad" };
  return { text: `${formatQty(stock, lang)} ${item.unit}`, cls: "pill-warn" };
}

function stockMeter(item: InventoryItem): { pct: number; color: string } | null {
  const stock = Number(item.current_stock);
  const threshold = Number(item.reorder_threshold);
  if (stock <= 0) return { pct: 4, color: "var(--bad)" };
  const urgent = item.days_remaining !== null && item.days_remaining <= 1.5;
  const color = urgent ? "var(--bad)" : "var(--warn)";
  if (item.below_reorder_threshold && threshold > 0) {
    return { pct: Math.max(8, Math.min(100, Math.round((stock / threshold) * 100))), color };
  }
  if (item.days_remaining !== null) {
    return { pct: Math.max(8, Math.min(100, Math.round((item.days_remaining / 7) * 100))), color };
  }
  return null;
}

function alertHref(type: string): string {
  if (type === "low_stock" || type === "stockout_risk" || type === "supplier_price") return "/inventory";
  if (type === "anomaly" || type === "void_rate") return "/sales";
  if (type === "margin_drop") return "/money";
  return "/alerts";
}

function greeting(lang: Lang): string {
  const h = new Date().getHours();
  if (lang === "en") {
    if (h < 12) return "Good morning";
    if (h < 18) return "Good afternoon";
    return "Good evening";
  }
  if (h < 11) return "Selamat pagi";
  if (h < 15) return "Selamat siang";
  if (h < 19) return "Selamat sore";
  return "Selamat malam";
}

const pane = (i: number) => ({ ["--i" as string]: i }) as React.CSSProperties;

export default function OverviewPage() {
  const { lang, isEn, t } = useLang();
  const periods = isEn ? PERIODS_EN : PERIODS_ID;
  const [period, setPeriod] = useState<PeriodValue>("week");
  const overview = useOwnerData<Overview>("/api/overview");
  const asked = periods.find((p) => p.value === period) ?? periods[0];
  const trend = useOwnerData<TrendPoint[]>(`/api/sales-trend?days=${asked.days * 2}`);
  const periodDef =
    periods.find((p) => trend.data && p.days * 2 === trend.data.length) ?? asked;
  const shownPeriod = periodDef.value;
  const window = periodDef.days;
  const trendStale = trend.loading && trend.data !== null;
  const fortnight = useOwnerData<TrendPoint[]>("/api/sales-trend?days=14");
  const items = useOwnerData<InventoryItem[]>("/api/items");
  const alerts = useOwnerData<AlertRow[]>("/api/alerts?limit=100");
  const pnl = useOwnerData<PnlMonth[]>("/api/pnl?months=6");
  const staff = useOwnerData<StaffMember[]>("/auth/staff");
  const ownerName = (staff.data ?? []).find((s) => s.role === "owner")?.name;

  const o = overview.data;

  const visible = (trend.data ?? []).slice(-window);
  const previous = (trend.data ?? []).slice(0, window);
  const visibleTotal = visible.reduce((s, p) => s + p.revenue, 0);
  const previousTotal = previous.reduce((s, p) => s + p.revenue, 0);
  const trendDelta = previousTotal > 0 ? ((visibleTotal - previousTotal) / previousTotal) * 100 : null;
  const chartReady = visible.length >= 2;
  const todayCollapsed = trend.data !== null && !chartReady;
  const visibleAvg = completedAverage(visible);

  // One consistent rule for today's sales comparison across KPI and Today trend:
  // Rp 0 before the first sale stays calm and neutral instead of flashing red -100%.
  const todayHasSales = o !== null && o.today_revenue > 0;
  const todayDeltaPct = todayHasSales ? o.today_delta_pct : null;
  const todayDeltaEmpty = !todayHasSales
    ? t("Belum ada penjualan hari ini", "No sales yet today")
    : t("Belum ada pembanding", "No comparison yet");

  const months = pnl.data ?? [];

  const atRisk = (items.data ?? [])
    .filter(
      (i) =>
        i.below_reorder_threshold ||
        (i.days_remaining !== null && i.days_remaining <= 3) ||
        runsOutBeforeDelivery(i),
    )
    .sort((a, b) => Number(a.current_stock) - Number(b.current_stock));
  const unacked = (alerts.data ?? []).filter((a) => !a.is_acknowledged);
  const alertSeverity: "high" | "medium" | "low" | "none" = unacked.some((a) => a.severity === "high")
    ? "high"
    : unacked.some((a) => a.severity === "medium")
      ? "medium"
      : unacked.length > 0
        ? "low"
        : "none";

  const days = fortnight.data ?? [];

  const reloadAll = () => {
    overview.reload();
    trend.reload();
    fortnight.reload();
    items.reload();
    alerts.reload();
    pnl.reload();
  };

  if (overview.error && !overview.data) {
    return (
      <div className="animate-fade-up">
        <Glass>
          <ErrorState onRetry={reloadAll} />
        </Glass>
      </div>
    );
  }

  const alertsCard = (
    <Glass
      className={`pane-in flex flex-col px-5 py-5 md:px-6 ${todayCollapsed ? "" : "md:col-span-6 xl:col-span-12"}`}
      style={pane(7)}
    >
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="section-title">{t("Peringatan", "Alerts")}</h2>
        {unacked.length > 0 && (
          <Link
            href="/alerts"
            className="inline-flex min-h-[44px] items-center text-[13px] font-semibold text-[color:var(--accent)] underline decoration-[color:var(--hairline-strong)] underline-offset-[3px] hover:decoration-[color:var(--ink)] xl:min-h-0"
          >
            {t("Lihat semua", "View all")} ({unacked.length}
            {(alerts.data?.length ?? 0) >= 100 ? "+" : ""})
          </Link>
        )}
      </div>
      {alerts.loading && !alerts.data ? (
        <Skeleton className="mt-2 h-40" />
      ) : unacked.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
          <EmptyState icon={<IconBell className="h-5 w-5" />} title={t("Tidak ada peringatan", "No open alerts")}>
            {t(
              "Kalau ada penjualan yang aneh atau stok kritis, kabarnya muncul di sini dan di WhatsApp.",
              "Unusual sales trends or critical stock warnings will appear here and on WhatsApp."
            )}
          </EmptyState>
        </div>
      ) : (
        <ul className={todayCollapsed ? "" : "xl:grid xl:grid-cols-2 xl:gap-x-8"}>
          {unacked.slice(0, 4).map((alert) => (
            <li
              key={alert.id}
              className={`hairline-t first:border-t-0 ${todayCollapsed ? "" : "xl:[&:nth-child(2)]:border-t-0"}`}
            >
              <Link href={alertHref(alert.type)} className="list-row list-row-action border-b-0">
                <AlertIcon type={alert.type} severity={alert.severity} />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium leading-snug">{alert.message}</p>
                  <p className="ink-faint mt-0.5 text-xs">
                    {new Date(alert.created_at).toLocaleDateString(isEn ? "en-GB" : "id-ID", {
                      day: "numeric",
                      month: "short",
                    })}
                  </p>
                </div>
                <SeverityBadge severity={alert.severity} />
                <RowChevron />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Glass>
  );

  const trendCard = (
    <Glass className={`pane-in flex flex-col overflow-hidden ${todayCollapsed ? "" : "md:col-span-6 xl:col-span-8"}`} style={pane(4)}>
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2.5 px-4 pt-4 md:px-6 md:pt-6 lg:flex-nowrap">
        <div className="min-w-0 flex-1">
          <h2 className="section-title">{t("Tren penjualan", "Sales trend")}</h2>
          {trend.data ? (
            <div className="refetch mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 md:mt-2" data-stale={trendStale}>
              <p className="figure text-[1.875rem] md:text-[2.375rem]">
                <Figure value={visibleTotal} />
              </p>
              {shownPeriod === "today" ? (
                <Delta
                  pct={todayDeltaPct}
                  label={t("vs kemarin jam yang sama", "vs same time yesterday")}
                  empty={todayDeltaEmpty}
                />
              ) : (
                <Delta pct={trendDelta} label={`vs ${periodDef.prior}`} />
              )}
            </div>
          ) : (
            <Skeleton className="mt-2 h-10 w-52" />
          )}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2 max-sm:w-full max-sm:items-stretch">
          <Segmented
            options={[...periods]}
            value={period}
            onChange={setPeriod}
            className="shrink-0 max-sm:w-full [&>button]:max-sm:px-1.5 [&>button]:max-sm:text-[13px]"
          />
          {trend.data && chartReady && (
            <p className="ink-soft flex items-center gap-3.5 text-[13px] max-sm:justify-end">
              {visibleAvg !== null && visibleAvg > 0 && (
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  <span className="inline-block w-3.5 border-t border-dashed border-[color:var(--ink-faint)]" aria-hidden />
                  {t("Rata-rata", "Avg")} {formatCompactRupiah(Math.round(visibleAvg), lang)}
                </span>
              )}
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block w-3.5 border-t-2 border-dotted border-[color:var(--chart-1)]" aria-hidden />
                {t("Hari ini", "Today")}
              </span>
            </p>
          )}
        </div>
      </div>
      <div
        className={`refetch ${chartReady || !trend.data ? "mt-1 h-52 w-full shrink-0 md:h-72 xl:h-auto xl:min-h-[18.5rem] xl:flex-1" : "w-full"}`}
        data-stale={trendStale}
      >
        {!trend.data && trend.loading && <Skeleton className="mx-6 mt-4 h-44" />}
        {!trend.data && !trend.loading && trend.error && <ErrorState onRetry={trend.reload} />}
        {trend.data && !chartReady && (
          <div className="surface-inset mx-4 mb-4 mt-3.5 flex flex-col gap-3 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center md:mx-6 md:mb-6 md:mt-4 md:py-4">
            <span className="icon-seat ink-soft" aria-hidden>
              <IconChart className="h-[18px] w-[18px]" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                {shownPeriod === "today"
                  ? t("Tren muncul mulai rentang 2 hari", "Trend charts start at 2+ days")
                  : t("Riwayat penjualan belum cukup", "Not enough sales history yet")}
              </p>
              <p className="ink-soft mt-0.5 text-[13px] leading-relaxed">
                {shownPeriod === "today"
                  ? t(
                      "Angka hari ini sudah tercatat di atas. Grafik butuh setidaknya 2 hari untuk dibandingkan.",
                      "Today's total is shown above. The chart needs at least 2 days to plot a trend."
                    )
                  : t(
                      "Grafik muncul setelah ada penjualan di setidaknya 2 hari.",
                      "The chart appears once sales are recorded across at least 2 days."
                    )}
              </p>
            </div>
            {shownPeriod === "today" && (
              <button
                type="button"
                onClick={() => setPeriod("week")}
                className="btn-quiet min-h-[44px] shrink-0 px-4 py-2 text-sm xl:min-h-0"
              >
                {t("Lihat 7 hari", "View 7 days")}
              </button>
            )}
          </div>
        )}
        {trend.data && chartReady && <TrendChart points={visible} showAverage />}
      </div>
    </Glass>
  );

  return (
    <div className="space-y-4 sm:space-y-6 xl:space-y-7">
      <OnboardingTour enabled={o !== null && !o.onboarding_completed} />

      <header className="pane-in flex flex-wrap items-end justify-between gap-x-8 gap-y-2.5 sm:gap-y-4" style={pane(0)}>
        <div className="min-w-0">
          <h1 className="page-title">
            {greeting(lang)}
            {ownerName ? `, ${ownerName}` : ""}
          </h1>
          <OperationalSummary
            loading={items.loading || alerts.loading}
            lowStock={atRisk.length}
            openAlerts={unacked.length}
            alertSeverity={alertSeverity}
            alertsCapped={(alerts.data?.length ?? 0) >= 100}
          />
        </div>
        <p className="ink-soft flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] sm:gap-x-3 sm:text-sm">
          <span className="inline-flex items-center gap-1.5 tabular-nums sm:gap-2">
            <MoonPhase date={new Date()} className="text-[15px] text-[color:var(--ink)]" />
            {new Date().toLocaleDateString(isEn ? "en-GB" : "id-ID", { weekday: "long", day: "numeric", month: "long" })}
          </span>
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium sm:gap-2 sm:px-3 sm:py-1.5 sm:text-[13px]"
            style={{ background: "var(--good-bg)", color: "var(--good)" }}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
            {t("Asisten WhatsApp aktif", "WhatsApp assistant active")}
          </span>
        </p>
      </header>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-6 xl:grid-cols-12 xl:gap-5">
        <div className="pane-in md:col-span-6 xl:col-span-12" style={pane(1)} data-tour="today">
          {o ? (
            <div className="glass-card grid grid-cols-2 lg:grid-cols-3">
              <StatCard
                className="col-span-2 border-b border-[color:var(--hairline)] lg:col-span-1 lg:border-b-0 lg:border-r"
                valueClassName="text-[2rem] sm:text-[2.125rem] lg:text-[1.75rem] xl:text-[2.375rem]"
                label={
                  <>
                    {t("Penjualan hari ini", "Today's sales")}{" "}
                    <span className="ink-faint font-normal">· {t("sebelum pajak", "before tax")}</span>
                  </>
                }
                help={
                  <HelpTip title={t("Penjualan hari ini", "Today's sales")}>
                    {t(
                      "Semua transaksi dari layar kasir sejak tengah malam, sebelum pajak (PB1). Riwayat transaksi di halaman Penjualan menampilkan yang dibayar pelanggan, sudah termasuk pajak, jadi angkanya bisa lebih besar. Pembandingnya penjualan kemarin sampai jam yang sama, jadi angkanya adil di jam berapa pun dibuka.",
                      "All POS sales since the start of the business day, before tax. Transaction history on the Sales page shows tax-inclusive customer totals. Compared against yesterday up to the same hour for a fair comparison at any time of day."
                    )}
                  </HelpTip>
                }
                value={<Figure value={o.today_revenue} />}
                deltaPct={todayDeltaPct}
                deltaLabel={t("vs kemarin jam yang sama", "vs same time yesterday")}
                deltaEmpty={todayDeltaEmpty}
                spark={days.map((d) => d.revenue)}
              />
              <StatCard
                className="border-r border-[color:var(--hairline)]"
                valueClassName="text-[1.5rem] sm:text-[1.875rem] lg:text-[1.75rem] xl:text-[2.25rem]"
                label={t("Stok menipis", "Low stock")}
                help={
                  <HelpTip title={t("Stok menipis", "Low stock")}>
                    {t(
                      "Barang di bawah batas minimum, yang habis dalam ±3 hari, atau yang habis sebelum kiriman berikutnya, kalau laju penjualan 14 hari terakhir bertahan.",
                      "Items below reorder threshold, running out within ~3 days, or projected to run out before the next supplier delivery based on 14-day usage."
                    )}
                  </HelpTip>
                }
                value={
                  items.loading ? "…" : (
                    <>
                      <Figure value={atRisk.length} kind="plain" />{" "}
                      <span className="ink-soft font-sans text-sm font-medium tracking-normal sm:text-base">
                        {t("item", atRisk.length === 1 ? "item" : "items")}
                      </span>
                    </>
                  )
                }
                footer={
                  <Link
                    href="/inventory"
                    className="inline-flex min-h-[36px] items-center gap-0.5 text-[13px] font-semibold text-[color:var(--accent)] hover:underline xl:min-h-0"
                  >
                    {t("Lihat detail", "View details")} <IconChevronRight className="h-3.5 w-3.5" />
                  </Link>
                }
              />
              <div data-tour="month" className="min-w-0">
                <StatCard
                  valueClassName="text-[1.125rem] min-[420px]:text-[1.35rem] sm:text-[1.75rem] lg:text-[1.75rem] xl:text-[2.25rem]"
                  hideSparkBelowLg
                  label={t("Untung bulan ini", "Profit this month")}
                  help={
                    <HelpTip title={t("Untung bulan ini", "Profit this month")}>
                      {t(
                        "Semua penjualan dikurangi pengeluaran yang tercatat (manual + dari foto nota). Dibandingkan dengan tanggal yang sama bulan lalu (misal 1-24 Nov lawan 1-24 Okt). Makin rajin catat, makin akurat.",
                        "Total sales minus recorded expenses (manual entries and scanned supplier receipts), compared against the same calendar stretch of last month."
                      )}
                    </HelpTip>
                  }
                  value={<Figure value={o.month_net} />}
                  deltaPct={o.month_net_delta_pct}
                  deltaLabel={t("vs periode sama bulan lalu", "vs same days last month")}
                  spark={months.map((m) => m.net)}
                />
              </div>
            </div>
          ) : (
            <Skeleton className="h-[132px] rounded-3xl" />
          )}
        </div>

        {todayCollapsed ? (
          <div className="flex flex-col gap-4 md:col-span-6 xl:col-span-8 xl:gap-5">
            {trendCard}
            {alertsCard}
          </div>
        ) : (
          trendCard
        )}

        <div className="flex flex-col gap-4 md:col-span-6 md:grid md:grid-cols-2 md:items-stretch xl:col-span-4 xl:flex xl:gap-5">
          <Glass
            className={`pane-in flex flex-col px-5 py-4 md:px-6 md:py-5 ${todayCollapsed ? "" : "xl:flex-1"}`}
            style={pane(5)}
            data-tour="attention"
          >
            <div className="mb-1.5 flex items-center justify-between gap-3">
              <h2 className="section-title">{t("Stok menipis", "Low stock")}</h2>
              {atRisk.length > 0 && (
                <span className="pill-warn tabular-nums">
                  {atRisk.length} {t("item", atRisk.length === 1 ? "item" : "items")}
                </span>
              )}
            </div>
            {items.loading && !items.data ? (
              <Skeleton className="mt-2 h-36" />
            ) : atRisk.length === 0 ? (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState icon={<IconLeaf className="h-5 w-5" />} title={t("Stok aman semua", "All stock healthy")}>
                  {t(
                    "Tidak ada barang di bawah batas minimum. Sistem cek ulang tiap malam.",
                    "No items below reorder threshold. Checked automatically every night."
                  )}
                </EmptyState>
              </div>
            ) : (
              <>
                <ul>
                  {atRisk.slice(0, 4).map((item) => {
                    const pill = stockPill(item, lang);
                    const meter = stockMeter(item);
                    return (
                      <li key={item.id}>
                        <Link href="/inventory" className="list-row list-row-action">
                          <ItemIcon name={item.name} />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{item.name}</p>
                            <p className="ink-faint truncate text-xs tabular-nums">
                              {item.days_remaining !== null
                                ? t(
                                    `±${formatQty(item.days_remaining, lang)} hari lagi`,
                                    `~${formatQty(item.days_remaining, lang)} days left`
                                  )
                                : t("jarang terjual", "low turnover")}
                            </p>
                          </div>
                          <div className="shrink-0 text-right">
                            <span className={pill.cls}>{pill.text}</span>
                            <p className="ink-faint mt-1 text-[11px] tabular-nums">
                              {t("Min.", "Min.")} {formatQty(item.reorder_threshold, lang)} {item.unit}
                            </p>
                            {meter && (
                              <span
                                className="ml-auto mt-1 block h-1 w-14 overflow-hidden rounded-full bg-[color:var(--fill)]"
                                aria-hidden
                              >
                                <span
                                  className="block h-full rounded-full"
                                  style={{ width: `${meter.pct}%`, background: meter.color }}
                                />
                              </span>
                            )}
                          </div>
                          <RowChevron />
                        </Link>
                      </li>
                    );
                  })}
                </ul>
                <div className="mt-auto pt-3">
                  <Link href="/inventory" className="btn-quiet min-h-[44px] w-full px-4 py-2 text-sm xl:min-h-0">
                    {t("Lihat semua stok", "View all inventory")}
                  </Link>
                </div>
              </>
            )}
          </Glass>

          <nav
            className="pane-in grid grid-cols-2 gap-3 xl:gap-3.5"
            style={pane(6)}
            aria-label={t("Aksi cepat", "Quick actions")}
          >
            <QuickAction
              href="/inventory"
              icon={<IconPlus className="h-[17px] w-[17px]" />}
              label={t("Tambah barang", "Add item")}
              hint={t("Stok dan menu", "Stock & menu")}
            />
            <QuickAction
              href="/sales"
              icon={<IconChart className="h-[17px] w-[17px]" />}
              label={t("Lihat laporan", "Sales report")}
              hint={t("Riwayat transaksi", "Transaction history")}
            />
            <QuickAction
              href="/settings#kasir"
              icon={<IconGear className="h-[17px] w-[17px]" />}
              label={t("Tautan kasir", "POS till link")}
              hint={t("Tablet dan staf", "Tablet & staff")}
            />
            <QuickAction
              href="/alerts"
              icon={<IconBell className="h-[17px] w-[17px]" />}
              label={t("Peringatan", "Alerts")}
              hint={
                unacked.length > 0
                  ? t(`${unacked.length} perlu ditindak`, `${unacked.length} unread`)
                  : t("Semua aman", "All clear")
              }
            />
          </nav>
        </div>

        {!todayCollapsed && alertsCard}
      </div>
    </div>
  );
}

function Delta({ pct, label, empty }: { pct: number | null; label: string; empty?: string }) {
  const { isEn } = useLang();
  if (pct === null) return empty ? <p className="ink-faint text-[13px]">{empty}</p> : null;
  const formatted = isEn ? Math.abs(pct).toFixed(1) : Math.abs(pct).toFixed(1).replace(".", ",");
  return (
    <p className="flex items-center gap-1.5 text-[13px]">
      <span
        className={`inline-flex items-center gap-0.5 font-semibold tabular-nums ${
          pct >= 0 ? "text-[color:var(--good)]" : "text-[color:var(--bad)]"
        }`}
      >
        {pct >= 0 ? <IconArrowUp className="h-3 w-3" /> : <IconArrowDown className="h-3 w-3" />}
        {formatted}%
      </span>
      <span className="ink-faint">{label}</span>
    </p>
  );
}

function QuickAction({ href, icon, label, hint }: { href: string; icon: React.ReactNode; label: string; hint: string }) {
  return (
    <Link href={href} className="tile-link min-h-[5.5rem] !rounded-2xl !p-3.5">
      <span className="flex items-start justify-between">
        <span className="icon-seat !h-8 !w-8">{icon}</span>
        <IconArrowUpRight className="tile-arrow h-4 w-4" />
      </span>
      <span className="mt-2.5 block min-w-0">
        <span className="block truncate text-[13.5px] font-semibold leading-tight">{label}</span>
        <span className="ink-faint mt-0.5 block truncate text-[11.5px]">{hint}</span>
      </span>
    </Link>
  );
}

function OperationalSummary({
  loading,
  lowStock,
  openAlerts,
  alertSeverity,
  alertsCapped,
}: {
  loading: boolean;
  lowStock: number;
  openAlerts: number;
  alertSeverity: "high" | "medium" | "low" | "none";
  alertsCapped: boolean;
}) {
  const { t } = useLang();
  if (loading) return <Skeleton className="mt-3 h-5 w-72 rounded-lg" />;

  const link =
    "font-medium text-[color:var(--ink)] underline decoration-[color:var(--hairline-strong)] underline-offset-[3px] transition-colors hover:decoration-[color:var(--ink)]";

  return (
    <p className="ink-soft mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13.5px] sm:mt-3 sm:text-[15px]">
      <span className="inline-flex items-center gap-1.5 sm:gap-2">
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ background: lowStock > 0 ? "var(--warn)" : "var(--good)" }}
          aria-hidden
        />
        {lowStock > 0 ? (
          <Link href="/inventory" className={link}>
            {t(
              `${lowStock} barang stok menipis`,
              `${lowStock} ${lowStock === 1 ? "item" : "items"} low on stock`
            )}
          </Link>
        ) : (
          <span>{t("Stok aman", "Stock healthy")}</span>
        )}
      </span>
      <span aria-hidden className="ink-faint">·</span>
      <span className="inline-flex items-center gap-1.5 sm:gap-2">
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{
            background:
              alertSeverity === "high"
                ? "var(--bad)"
                : alertSeverity === "medium"
                  ? "var(--warn)"
                  : alertSeverity === "low"
                    ? "var(--ink-faint)"
                    : "var(--good)",
          }}
          aria-hidden
        />
        {openAlerts > 0 ? (
          <Link href="/alerts" className={link}>
            {openAlerts}
            {alertsCapped ? "+" : ""}{" "}
            {t("peringatan perlu ditindak", openAlerts === 1 ? "alert needs attention" : "alerts need attention")}
          </Link>
        ) : (
          <span>{t("Tidak ada peringatan baru", "No new alerts")}</span>
        )}
      </span>
    </p>
  );
}
