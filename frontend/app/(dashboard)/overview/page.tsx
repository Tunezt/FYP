"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useOwnerData } from "@/lib/hooks";
import { cafeHour, useCafeClock } from "@/lib/cafe-clock";
import { longDayLabel, shortDateLabel } from "@/lib/dates";
import { formatAlertText, formatCompactRupiah, formatDaysLeft, formatQty, formatRupiah } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import { byStockUrgency, SERVED_SHORT, stockLevel, type AlertRow, type InventoryItem, type Overview, type PnlMonth, type StaffMember, type TrendPoint } from "@/lib/types";
import { AlertIcon, EmptyState, ErrorState, Glass, ItemIcon, RowChevron, Segmented, Skeleton } from "@/components/ui";
import {
  IconArrowUpRight,
  IconBell,
  IconBox,
  IconChart,
  IconCheck,
  IconChevronRight,
  IconGear,
  IconLeaf,
  IconPlus,
  IconReceipt,
  IconShop,
} from "@/components/icons";
import { HelpTip } from "@/components/HelpTip";
import { OnboardingTour } from "@/components/OnboardingTour";
import { Delta, StatCard } from "@/components/StatCard";
import { useWhatsApp } from "@/components/WhatsAppStatus";
import { Figure, MoonPhase, PageTitle } from "@/components/motion";
import { completedAverage, firstSteps } from "@/lib/first-days";
import { TrendChart } from "@/components/charts";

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

const severityWord = (severity: string, isEn: boolean) =>
  severity === "high" ? (isEn ? "high" : "penting") : severity === "medium" ? (isEn ? "medium" : "sedang") : "info";

function alertDestination(type: string, isEn: boolean, metric?: string | null): { href: string; label: string } {
  if (type === "low_stock" || type === "stockout_risk" || metric === SERVED_SHORT) {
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
  return { href: "/alerts", label: isEn ? "Open alert" : "Lihat detail" };
}

function greeting(lang: Lang): string {
  const h = cafeHour();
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

/** How tall the low-stock list was last time, as "width x height" of its box. */
const LIST_ROOM_KEY = "wp_low_stock_room";

const pane = (i: number) => ({ ["--i" as string]: i }) as React.CSSProperties;

export default function OverviewPage() {
  const { lang, isEn, t } = useLang();
  useCafeClock();
  const periods = isEn ? PERIODS_EN : PERIODS_ID;
  const [period, setPeriod] = useState<PeriodValue>("week");
  const overview = useOwnerData<Overview>("/api/overview");
  const asked = periods.find((p) => p.value === period) ?? periods[0];
  const trend = useOwnerData<TrendPoint[]>(`/api/sales-trend?days=${asked.days * 2}`);
  const periodDef =
    periods.find((p) => trend.data && p.days * 2 === trend.data.length) ?? asked;
  const shownPeriod = periodDef.value;
  const span = periodDef.days;
  const trendStale = trend.loading && trend.data !== null;
  const fortnight = useOwnerData<TrendPoint[]>("/api/sales-trend?days=14");
  const items = useOwnerData<InventoryItem[]>("/api/items");
  const alerts = useOwnerData<AlertRow[]>("/api/alerts?limit=100");
  const whatsapp = useWhatsApp();
  const pnl = useOwnerData<PnlMonth[]>("/api/pnl?months=6");
  const staff = useOwnerData<StaffMember[]>("/auth/staff");
  const ownerName = (staff.data ?? []).find((s) => s.role === "owner")?.name;

  const o = overview.data;

  const visible = (trend.data ?? []).slice(-span);
  const previous = (trend.data ?? []).slice(0, span);
  const visibleTotal = visible.reduce((s, p) => s + p.revenue, 0);
  const previousTotal = previous.reduce((s, p) => s + p.revenue, 0);
  const trendDelta = previousTotal > 0 ? ((visibleTotal - previousTotal) / previousTotal) * 100 : null;
  const chartReady = visible.length >= 2;
  const visibleAvg = completedAverage(visible);

  // One consistent rule for today's sales comparison across KPI and Today trend:
  // Rp 0 before the first sale stays calm and neutral instead of flashing red -100%.
  const refundsEarlier = o?.today_refunds_earlier ?? 0;
  const todayHasSales = o !== null && (o.today_revenue !== 0 || refundsEarlier > 0);
  const todayDeltaPct = todayHasSales ? o.today_delta_pct : null;
  const todayDeltaEmpty = !todayHasSales
    ? o && o.yesterday_revenue > 0
      ? t(`Belum ada penjualan · kemarin ${formatRupiah(o.yesterday_revenue, lang)}`, `No sales yet · yesterday ${formatRupiah(o.yesterday_revenue, lang)}`)
      : t("Belum ada penjualan hari ini", "No sales yet today")
    : t("Belum ada pembanding", "No comparison yet");

  // Counted once everything is here, so the number does not run up while the page loads.
  const steps =
    o !== null && items.data !== null && (staff.data !== null || !staff.loading)
      ? firstSteps(o, { items: items.data.length, staff: (staff.data ?? []).filter((s) => s.is_active && s.role !== "owner").length, revenue: visibleTotal })
      : null;
  const isFirstRun = steps !== null;
  const months = pnl.data ?? [];

  const atRisk = (items.data ?? []).filter((i) => stockLevel(i) !== null).sort(byStockUrgency);
  const unacked = (alerts.data ?? []).filter((a) => !a.is_acknowledged);
  const alertSeverity: "high" | "medium" | "low" | "none" = unacked.some((a) => a.severity === "high")
    ? "high"
    : unacked.some((a) => a.severity === "medium")
      ? "medium"
      : unacked.length > 0
        ? "low"
        : "none";

  const days = fortnight.data ?? [];

  // Choosing a period without a chart makes the row shorter: it closes up
  // instead of snapping.
  const row = useRef<HTMLDivElement>(null);
  const rowHeight = useRef(0);
  const layout = trend.data === null ? "loading" : chartReady ? "chart" : "note";
  const layoutWas = useRef(layout);
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const before = rowHeight.current;
    const after = el.offsetHeight;
    const changed = layoutWas.current !== layout && layoutWas.current !== "loading";
    layoutWas.current = layout;
    rowHeight.current = after;
    if (!changed || !before || before === after || window.innerWidth <= 900) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    el.animate([{ height: `${before}px` }, { height: `${after}px` }], {
      duration: 330,
      easing: "cubic-bezier(.18,.88,.21,1)",
    });
  });

  // The list decides how tall the row is, and with it the chart. While it loads
  // it keeps the room it took last time, so nothing moves when it arrives.
  const list = useRef<HTMLDivElement>(null);
  const [listRoom, setListRoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    const [width, height] = (localStorage.getItem(LIST_ROOM_KEY) ?? "").split("x").map(Number);
    if (height > 0 && width === list.current?.offsetWidth) setListRoom(height);
  }, []);
  useEffect(() => {
    const el = list.current;
    const first = el?.firstElementChild as HTMLElement | null | undefined;
    const last = el?.lastElementChild as HTMLElement | null | undefined;
    if (!items.data || !el || !first || !last) return;
    const under = last.matches(".ov-product") ? parseFloat(getComputedStyle(last).marginBottom) : 0;
    localStorage.setItem(LIST_ROOM_KEY, `${el.offsetWidth}x${last.getBoundingClientRect().bottom - first.getBoundingClientRect().top + under}`);
  }, [items.data, lang]);
  const listPending = items.loading && !items.data;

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
      <div className="animate-fade-up space-y-6">
        <header>
          <PageTitle>{t("Ringkasan", "Overview")}</PageTitle>
        </header>
        <Glass>
          <ErrorState onRetry={reloadAll} />
        </Glass>
      </div>
    );
  }

  return (
    <>
      <OnboardingTour enabled={o !== null && !o.onboarding_completed} />

      <header className="page-head ov-head mb-[var(--g)]">
        <div className="min-w-0">
          {/* Greets once, by name: the letters wait for it instead of running twice. */}
          {staff.data || !staff.loading ? (
            <PageTitle>{`${greeting(lang)}${ownerName ? `, ${ownerName}` : ""}`}</PageTitle>
          ) : (
            <p className="page-title" aria-hidden>
              {"\u00A0"}
            </p>
          )}
          <OperationalSummary
            loading={items.loading || alerts.loading}
            firstRun={isFirstRun}
            lowStock={atRisk.length}
            stockOut={atRisk.some((i) => stockLevel(i) === "high")}
            openAlerts={unacked.length}
            alertSeverity={alertSeverity}
            alertsCapped={unacked.length >= 100}
            stockKnown={items.data !== null}
            alertsKnown={alerts.data !== null}
          />
        </div>
        <div className="ov-status">
          <span className="inline-flex items-center gap-[7px]">
            <MoonPhase date={new Date()} className="text-[15px]" />
            {longDayLabel(new Date(), undefined, lang)}
          </span>
          {whatsapp.data && whatsapp.data.state !== "off" && (
            <span className="ov-online">
              <span
                className="ov-dot"
                style={whatsapp.data.state === "connected" ? undefined : { background: "var(--bad)" }}
                aria-hidden
              />
              {whatsapp.data.state === "connected"
                ? t("Asisten WhatsApp aktif", "WhatsApp assistant active")
                : t("Asisten WhatsApp terputus", "WhatsApp assistant offline")}
            </span>
          )}
        </div>
      </header>

      {steps && <FirstRunChecklist done={steps} />}

      {o ? (
        <section className="ov-metrics" aria-label={t("Angka hari ini", "Today's numbers")} data-tour="today">
          <StatCard
            order={0}
            wide
            label={
              <>
                {t("Penjualan hari ini", "Today's sales")} <span>· {t("sebelum pajak", "before tax")}</span>
              </>
            }
            help={
              <HelpTip title={t("Penjualan hari ini", "Today's sales")}>
                {t(
                  "Semua transaksi dari layar kasir sejak awal hari usaha, sesudah diskon, promo, voucher dan poin. Pajak (PB1), service dan ongkir tidak dihitung. Refund dikurangi di hari uangnya dikembalikan. Riwayat transaksi di halaman Penjualan menampilkan yang dibayar pelanggan, sudah termasuk pajak, jadi angkanya bisa beda. Pembandingnya penjualan kemarin sampai jam yang sama, jadi angkanya adil di jam berapa pun dibuka.",
                  "All POS sales since the start of the business day, after discounts, promos, vouchers and points. Tax, service charge and delivery fees are not counted. Refunds come off on the day the money went back. Transaction history on the Sales page shows tax-inclusive customer totals, so it can differ. Compared against yesterday up to the same hour for a fair comparison at any time of day."
                )}
              </HelpTip>
            }
            value={<Figure value={o.today_revenue} />}
            spark={days.map((d) => d.revenue)}
            footer={
              <>
                <Delta pct={todayDeltaPct} label={t("vs kemarin jam yang sama", "vs same time yesterday")} empty={todayDeltaEmpty} />
                {refundsEarlier > 0 && (
                  <p className="ov-delta">
                    {t("Sudah dikurangi refund hari lain", "Already less refunds from other days")} {formatRupiah(refundsEarlier, lang)}
                  </p>
                )}
              </>
            }
          />
          <StatCard
            order={1}
            label={t("Stok menipis", "Low stock")}
            help={
              <HelpTip title={t("Stok menipis", "Low stock")}>
                {t(
                  "Barang di bawah batas minimum, yang habis dalam ±3 hari, atau yang habis sebelum kiriman berikutnya (7 hari kalau belum ada dua kiriman), kalau laju pemakaian 14 hari terakhir bertahan.",
                  "Items below reorder threshold, running out within ~3 days, or projected to run out before the next supplier delivery (7 days until there have been two), based on 14-day usage."
                )}
              </HelpTip>
            }
            value={
              !items.data ? (
                "…"
              ) : (
                <>
                  <Figure value={atRisk.length} kind="plain" /> <small>{t("item", atRisk.length === 1 ? "item" : "items")}</small>
                </>
              )
            }
            footer={
              <Link href="/inventory" className="ov-action">
                {t("Lihat detail", "View details")} <IconChevronRight />
              </Link>
            }
          />
          <StatCard
            order={2}
            data-tour="month"
            sparkOnPhone={false}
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
            spark={months.map((m) => m.net)}
            footer={<Delta pct={o.month_net_delta_pct} label={t("vs periode sama bulan lalu", "vs same days last month")} />}
          />
        </section>
      ) : (
        <section className="ov-metrics" aria-busy="true">
          {[0, 1, 2].map((n) => (
            <div key={n} className="glass-card ov-metric" data-wide={n === 0}>
              <Skeleton className="h-4 w-32 max-w-full rounded-lg" />
              <Skeleton className="h-8 w-36 max-w-full rounded-xl" />
              <Skeleton className="h-3.5 w-24 max-w-full rounded-lg" />
            </div>
          ))}
        </section>
      )}

      <div className="ov-primary" ref={row}>
        <Glass className="pane-in ov-trend" style={pane(3)}>
          <div className="ov-row">
            <h2 className="section-title">{t("Tren penjualan", "Sales trend")}</h2>
            <Segmented options={[...periods]} value={period} onChange={setPeriod} className="ov-periods" />
          </div>
          {trend.data ? (
            <div className="ov-reading refetch" data-stale={trendStale} aria-live="polite">
              <p className="ov-number">
                <Figure value={visibleTotal} />
              </p>
              {shownPeriod === "today" ? (
                <Delta pct={todayDeltaPct} label={t("vs kemarin", "vs yesterday")} empty={todayDeltaEmpty} />
              ) : (
                <Delta pct={trendDelta} label={`vs ${periodDef.prior}`} />
              )}
              {chartReady && visibleAvg !== null && visibleAvg > 0 && (
                <span className="ov-average">
                  <i aria-hidden />
                  {t("Rata-rata hari penuh", "Full-day avg")} {formatCompactRupiah(Math.round(visibleAvg), lang)}
                </span>
              )}
            </div>
          ) : trend.error && !trend.loading ? null : (
            <Skeleton className="mt-2 h-14 w-52 md:mt-1 md:h-[calc(clamp(28px,2.38vw,40px)*1.22)]" />
          )}
          {!trend.data && trend.error && !trend.loading ? (
            <ErrorState onRetry={trend.reload} />
          ) : !trend.data || listPending ? (
            // Drawn once, at the height the list beside it leaves.
            <Skeleton className="ov-plot" />
          ) : chartReady ? (
            <div className="ov-plot refetch" data-stale={trendStale}>
              <TrendChart points={visible} showAverage />
            </div>
          ) : (
            <div className="ov-empty">
              <div>
                <IconChart className="icon" />
                <h3>
                  {shownPeriod === "today"
                    ? t("Tren muncul mulai rentang 2 hari", "Trend charts start at 2+ days")
                    : t("Riwayat penjualan belum cukup", "Not enough sales history yet")}
                </h3>
                <p>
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
                {shownPeriod === "today" && (
                  <button type="button" onClick={() => setPeriod("week")} className="ov-action">
                    {t("Lihat 7 hari", "View 7 days")} <IconChevronRight />
                  </button>
                )}
              </div>
            </div>
          )}
        </Glass>

        <Glass className="pane-in ov-stock" style={pane(4)} data-tour="attention">
          <div className="ov-row mb-3">
            <h2 className="section-title my-1">{t("Stok menipis", "Low stock")}</h2>
            {atRisk.length > 0 && (
              <span className="badge" data-level={stockLevel(atRisk[0]) ?? undefined}>
                {atRisk.length} {t("item", atRisk.length === 1 ? "item" : "items")}
              </span>
            )}
          </div>
          <div ref={list} className="ov-list">
            {listPending ? (
              <div className={listRoom ? "pb-3.5" : undefined} style={{ height: listRoom ?? 144 }}>
                <Skeleton className="h-full" />
              </div>
            ) : !items.data ? (
              <ErrorState onRetry={items.reload} />
            ) : atRisk.length === 0 ? (
              <div className="my-auto flex justify-center">
                <EmptyState icon={<IconLeaf className="h-5 w-5" />} title={t("Stok aman semua", "All stock healthy")} tone="good">
                  {t(
                    "Tidak ada barang di bawah batas minimum. Sistem cek ulang tiap malam.",
                    "No items below reorder threshold. Checked automatically every night."
                  )}
                </EmptyState>
              </div>
            ) : (
              atRisk.slice(0, 4).map((item) => (
                <Link key={item.id} href="/inventory" className="ov-product">
                  <ItemIcon name={item.name} className="photo" />
                  <span className="min-w-0">
                    <span className="block truncate">{item.name}</span>
                    <small>
                      {item.made_to_order
                        ? t(`Bahan habis: ${item.limiting_ingredient ?? "–"}`, `Ingredient out: ${item.limiting_ingredient ?? "–"}`)
                        : Number(item.current_stock) <= 0
                        ? t("habis", "out of stock")
                        : item.days_remaining !== null
                        ? t(
                            `${formatDaysLeft(item.days_remaining, lang)} lagi di laju sekarang`,
                            `${formatDaysLeft(item.days_remaining, lang)} left at this pace`
                          )
                        : Number(item.sell_price) > 0
                          ? t("jarang terjual", "low turnover")
                          : t("bahan", "ingredient")}
                    </small>
                  </span>
                  <span className="left">
                    <b className="badge" data-level={stockLevel(item)}>
                      {item.made_to_order ? 0 : formatQty(Math.max(0, Number(item.current_stock)), lang)} {item.unit}
                    </b>
                    {!item.made_to_order && (
                      <small>
                        {t("Minimum", "Minimum")} {formatQty(item.reorder_threshold, lang)} {item.unit}
                      </small>
                    )}
                  </span>
                  <IconChevronRight aria-hidden />
                </Link>
              ))
            )}
          </div>
          <Link className="ov-all" href="/inventory">
            {t("Lihat semua stok", "View all inventory")}
          </Link>
        </Glass>
      </div>

      <div className="ov-lower">
        <Glass className="pane-in ov-warnings" style={pane(5)}>
          <div className="ov-row mb-[5px]">
            <h2 className="section-title">{t("Peringatan", "Alerts")}</h2>
            {unacked.length > 0 && (
              <Link href="/alerts" className="ov-action !self-center">
                {t("Lihat semua", "View all")} ({unacked.length}
                {unacked.length >= 100 ? "+" : ""})
              </Link>
            )}
          </div>
          {alerts.loading && !alerts.data ? (
            <Skeleton className="mt-2 h-40" />
          ) : !alerts.data ? (
            <ErrorState onRetry={alerts.reload} />
          ) : unacked.length === 0 ? (
            <div className="flex flex-1 items-center justify-center">
              <EmptyState icon={<IconBell className="h-5 w-5" />} title={t("Tidak ada peringatan", "No open alerts")} tone="good">
                {t(
                  "Kalau ada penjualan yang aneh atau stok kritis, kabarnya muncul di sini dan di WhatsApp.",
                  "Unusual sales trends or critical stock warnings will appear here and on WhatsApp."
                )}
              </EmptyState>
            </div>
          ) : (
            <ul className="ov-alerts">
              {unacked.slice(0, 4).map((alert) => {
                const dest = alertDestination(alert.type, isEn, alert.metric);
                return (
                  <li key={alert.id}>
                    <Link href={dest.href} className="ov-alert">
                      <AlertIcon type={alert.metric === SERVED_SHORT ? "low_stock" : alert.type} />
                      <span className="min-w-0">
                        <span className="text">{formatAlertText(alert.message, isEn)}</span>
                        <small>
                          {shortDateLabel(new Date(alert.created_at), undefined, lang)}{" "}
                          · {dest.label}
                        </small>
                      </span>
                      <span className="badge" data-level={alert.severity}>
                        {severityWord(alert.severity, isEn)}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </Glass>

        <nav className="ov-quick" aria-label={t("Aksi cepat", "Quick actions")}>
          <QuickAction
            order={6}
            href="/inventory?tambah=1"
            icon={<IconPlus />}
            label={t("Tambah barang", "Add item")}
            hint={t("Stok dan menu", "Stock & menu")}
          />
          <QuickAction
            order={7}
            href="/sales"
            icon={<IconChart />}
            label={t("Lihat laporan", "Sales report")}
            hint={t("Riwayat transaksi", "Transaction history")}
          />
          <QuickAction
            order={8}
            href="/settings#kasir"
            icon={<IconGear />}
            label={t("Tautan kasir", "POS till link")}
            hint={t("Tablet dan staf", "Tablet & staff")}
          />
          <QuickAction
            order={9}
            href="/alerts"
            icon={<IconBell />}
            label={t("Peringatan", "Alerts")}
            hint={
              unacked.length > 0
                ? t(`${unacked.length}${unacked.length >= 100 ? "+" : ""} perlu ditindak`, `${unacked.length}${unacked.length >= 100 ? "+" : ""} unread`)
                : alerts.data
                  ? t("Semua aman", "All clear")
                  : "…"
            }
          />
        </nav>
      </div>
    </>
  );
}

function QuickAction({
  href,
  icon,
  label,
  hint,
  order,
}: {
  href: string;
  icon: React.ReactNode;
  label: string;
  hint: string;
  order: number;
}) {
  return (
    <Link href={href} className="tile-link pane-in" style={pane(order)}>
      <span className="icon-seat">{icon}</span>
      <IconArrowUpRight />
      <span className="w-full">
        {label}
        <small>{hint}</small>
      </span>
    </Link>
  );
}

function OperationalSummary({
  loading,
  firstRun,
  lowStock,
  stockOut,
  openAlerts,
  alertSeverity,
  alertsCapped,
  stockKnown,
  alertsKnown,
}: {
  loading: boolean;
  firstRun: boolean;
  lowStock: number;
  /** One of them is out, or lasts a day or less. */
  stockOut: boolean;
  openAlerts: number;
  alertSeverity: "high" | "medium" | "low" | "none";
  alertsCapped: boolean;
  /** "All fine" is only ever said about data that has arrived. */
  stockKnown: boolean;
  alertsKnown: boolean;
}) {
  const { t } = useLang();
  if (loading) return <Skeleton className="mt-[7px] h-[17.5px] w-72 rounded-lg md:h-[19px]" />;

  if (firstRun) {
    return (
      <p className="ink-soft mt-3 flex items-start gap-2 text-[15px] leading-snug">
        <span className="mt-[0.45rem] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: "var(--accent)" }} aria-hidden />
        <span>
          {t(
            "Usaha baru siap dimulai — lengkapi langkah awal di bawah untuk membuka kasir.",
            "New business ready — finish the quick setup steps below to start selling."
          )}
        </span>
      </p>
    );
  }

  const alertDot =
    alertSeverity === "high"
      ? "var(--bad-fill)"
      : alertSeverity === "medium"
        ? "var(--warn-mark)"
        : alertSeverity === "low"
          ? "var(--ink-faint)"
          : "var(--good)";
  const dot = (color: string) => <span className="ov-dot" style={{ background: color }} aria-hidden />;

  return (
    <div className="ov-summary">
      {lowStock > 0 ? (
        <Link href="/inventory">
          {dot(stockOut ? "var(--bad-fill)" : "var(--warn-mark)")}
          {t(`${lowStock} barang stok menipis`, `${lowStock} ${lowStock === 1 ? "item" : "items"} low on stock`)}
        </Link>
      ) : (
        <span className="calm">
          {dot(stockKnown ? "var(--good)" : "var(--ink-faint)")}
          {stockKnown ? t("Stok aman", "Stock healthy") : t("Stok …", "Stock …")}
        </span>
      )}
      <span aria-hidden>·</span>
      {openAlerts > 0 ? (
        <Link href="/alerts">
          {dot(alertDot)}
          {openAlerts}
          {alertsCapped ? "+" : ""}{" "}
          {t("peringatan perlu ditindak", openAlerts === 1 ? "alert needs attention" : "alerts need attention")}
        </Link>
      ) : (
        <span className="calm">
          {dot(alertsKnown ? alertDot : "var(--ink-faint)")}
          {alertsKnown ? t("Tidak ada peringatan baru", "No new alerts") : t("Peringatan …", "Alerts …")}
        </span>
      )}
    </div>
  );
}

/** Toast Now-inspired go-live checklist for a business that has not sold yet:
 * 3 concrete next taps, and which of them are done. */
function FirstRunChecklist({ done }: { done: readonly boolean[] }) {
  const { t } = useLang();
  const tasks = [
    {
      href: "/inventory",
      icon: <IconBox className="h-[18px] w-[18px]" />,
      title: t("Tambah barang & menu", "Add menu & stock items"),
      desc: t("Ketik langsung di Stok, impor Excel, atau kirim foto buku stok lewat WhatsApp.", "Add manually in Inventory, import Excel, or send a stock-sheet photo on WhatsApp."),
      cta: t("Isi stok", "Add items"),
    },
    {
      href: "/settings",
      icon: <IconShop className="h-[18px] w-[18px]" />,
      title: t("Pasangkan layar kasir & staf", "Pair POS till & staff"),
      desc: t("Buat PIN tiap kasir, buka tautan kasir di tablet toko, lalu buka shift.", "Set a PIN for each cashier, open the POS link on the shop tablet, then open a shift."),
      cta: t("Buka Pengaturan", "Open Settings"),
    },
    {
      href: "/sales",
      icon: <IconReceipt className="h-[18px] w-[18px]" />,
      title: t("Catat penjualan pertama", "Record your first sale"),
      desc: t("Penjualan dari kasir atau nota kertas langsung mengisi grafik dan laporan harian.", "Orders from the till or paper slips immediately populate your charts and reports."),
      cta: t("Ke Penjualan", "Go to Sales"),
    },
  ];

  return (
    <section className="group-card pane-in mb-[var(--g)]" style={pane(1)} aria-label={t("Langkah mulai usaha", "Getting started checklist")}>
      <div className="day-header flex-wrap gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="section-title">{t("Langkah mulai usaha", "Get your shop live")}</h2>
          <p className="ink-soft mt-0.5 text-xs">
            {t("Selesaikan 3 hal ini agar kasir, stok, dan laporan mulai berjalan.", "Complete these 3 steps so your till, inventory, and daily reports come alive.")}
          </p>
        </div>
        <span className="pill-quiet gap-1 tabular-nums">
          <IconCheck className="h-3.5 w-3.5" /> {t(`${done.filter(Boolean).length} dari 3 selesai`, `${done.filter(Boolean).length} of 3 done`)}
        </span>
      </div>
      <ul className="group-body">
        {tasks.map((item, n) => (
          <li key={item.href}>
            <Link
              href={item.href}
              className="list-row list-row-action py-3.5"
              style={{ ["--row-inset" as string]: "4.25rem" }}
            >
              <span
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                style={done[n] ? { color: "var(--good)", boxShadow: "inset 0 0 0 1.5px currentColor" } : { boxShadow: "inset 0 0 0 1.5px var(--hairline-strong)" }}
                role={done[n] ? "img" : undefined}
                aria-label={done[n] ? t("Selesai", "Done") : undefined}
                aria-hidden={!done[n]}
              >
                {done[n] && <IconCheck className="h-3.5 w-3.5" />}
              </span>
              <span className="icon-seat h-10 w-10">{item.icon}</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">{item.title}</p>
                <p className="ink-soft mt-0.5 text-xs leading-relaxed">{item.desc}</p>
              </div>
              <span className="chip-btn hidden shrink-0 sm:inline-flex">{item.cta}</span>
              <RowChevron />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
