"use client";

import { useState } from "react";
import { lookAgain } from "@/lib/api";
import { useOwnerData } from "@/lib/hooks";
import { shortDateLabel } from "@/lib/dates";
import { formatCompactRupiah, formatQty, formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import type { Business, OrdersPage, PricingSettings, StaffMember, TrendPoint } from "@/lib/types";
import { EmptyState, ErrorState, Glass, PaneHead, Segmented, Skeleton } from "@/components/ui";
import { IconChart, IconChevronLeft, IconChevronRight } from "@/components/icons";
import { TransactionHistory } from "@/components/TransactionHistory";
import { HistoryFilters } from "@/components/HistoryFilters";
import { ReversalPanel } from "@/components/ReversalPanel";
import { BackdatedSaleForm } from "@/components/BackdatedSaleForm";
import { Figure, PageTitle } from "@/components/motion";
import { averageWithToday, completedAverage } from "@/lib/first-days";
import { TrendChart } from "@/components/charts";

const RANGES_ID = [
  { value: "7", label: "7 hari" },
  { value: "30", label: "30 hari" },
  { value: "90", label: "90 hari" },
] as const;
const RANGES_EN = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
] as const;

export default function SalesPage() {
  const { lang, isEn, t } = useLang();
  const ranges = isEn ? RANGES_EN : RANGES_ID;
  const [range, setRange] = useState<"7" | "30" | "90">("30");
  const [page, setPage] = useState(1);
  const [staffId, setStaffId] = useState("");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const filterQuery =
    (staffId ? `&staff_id=${staffId}` : "") +
    (since ? `&since=${since}` : "") +
    (until ? `&until=${until}` : "");
  const filtered = filterQuery !== "";
  const trend = useOwnerData<TrendPoint[]>(`/api/sales-trend?days=${range}`);
  const sales = useOwnerData<OrdersPage>(
    `/api/orders?limit=40&offset=${(page - 1) * 40}${filterQuery}`
  );
  const staff = useOwnerData<StaffMember[]>("/auth/staff");
  const onFilter = (fn: (v: string) => void) => (value: string) => {
    setPage(1);
    fn(value);
  };
  const business = useOwnerData<Business>("/api/business");
  const pricing = useOwnerData<PricingSettings>("/api/pricing-settings");
  const tz = business.data?.timezone;
  const dayStart = business.data?.day_start_hour ?? 0;

  const totalPages = sales.data ? Math.max(1, Math.ceil(sales.data.total / 40)) : 1;
  // Bills cancelled before payment stand in the list too, so what it says it found includes them.
  const found = (sales.data?.total ?? 0) + (sales.data?.cancelled_total ?? 0);
  const rangeTotal = (trend.data ?? []).reduce((sum, p) => sum + p.revenue, 0);
  const rangeTx = (trend.data ?? []).reduce((sum, p) => sum + p.transactions, 0);
  const points = trend.data ?? [];
  const best = points.reduce<TrendPoint | null>((top, p) => (!top || p.revenue > top.revenue ? p : top), null);
  const daysShown = trend.data ? trend.data.length : range;
  const salesAvg = completedAverage(points);
  const avgWithToday = averageWithToday(points);

  return (
    <div className="animate-fade-up space-y-[var(--g)]">
      <header className="page-head">
        <PageTitle>{t("Penjualan", "Sales")}</PageTitle>
        <Segmented options={[...ranges]} value={range} onChange={setRange} className="w-full sm:w-auto" />
      </header>

      <div className="grid gap-[var(--g)] xl:grid-cols-12">
        <section className="glass-card flex flex-col p-4 md:p-5 xl:order-2 xl:col-span-4">
          <h2 className="ink-soft text-sm font-medium">
            {t(`Total ${daysShown} hari terakhir`, `Last ${daysShown} days total`)}
            <span className="ink-faint font-normal"> · {t("sebelum pajak", "before tax")}</span>
          </h2>
          {trend.data ? (
            <>
              <p className="figure mt-4 text-[2.25rem] md:text-[2.5rem]">
                <Figure value={rangeTotal} />
              </p>
              <dl className="mt-auto grid grid-cols-2 gap-x-4 gap-y-4 pt-6 text-sm xl:grid-cols-1 xl:gap-y-0">
                <div className="xl:flex xl:items-baseline xl:justify-between xl:gap-3 xl:py-2.5">
                  <dt className="ink-soft">{t("Transaksi", "Transactions")}</dt>
                  <dd className="font-semibold tabular-nums">{formatQty(rangeTx, lang)}</dd>
                </div>
                <div className="xl:hairline-t xl:flex xl:items-baseline xl:justify-between xl:gap-3 xl:py-2.5">
                  <dt className="ink-soft">{t("Rata-rata s.d. hari ini", "Average incl. today")}</dt>
                  <dd className="font-semibold tabular-nums">
                    {avgWithToday !== null ? formatRupiah(Math.round(avgWithToday), lang) : "—"}
                  </dd>
                </div>
                <div className="xl:hairline-t xl:flex xl:items-baseline xl:justify-between xl:gap-3 xl:py-2.5">
                  <dt className="ink-soft">{t("Rata-rata per struk", "Average ticket")}</dt>
                  <dd className="font-semibold tabular-nums">
                    {rangeTx > 0 ? formatRupiah(Math.round(rangeTotal / rangeTx), lang) : "—"}
                  </dd>
                </div>
                <div className="xl:hairline-t xl:flex xl:items-baseline xl:justify-between xl:gap-3 xl:py-2.5">
                  <dt className="ink-soft">{t("Hari terbaik", "Best day")}</dt>
                  <dd className="font-semibold tabular-nums xl:text-right">
                    {best && best.revenue > 0 ? (
                      <>
                        <span className="whitespace-nowrap">
                          {shortDateLabel(new Date(best.date), "UTC", lang)}
                        </span>
                        <span className="ink-soft block whitespace-nowrap text-[13px] font-medium min-[1700px]:ml-2 min-[1700px]:inline min-[1700px]:text-sm">
                          {formatRupiah(best.revenue, lang)}
                        </span>
                      </>
                    ) : (
                      "—"
                    )}
                  </dd>
                </div>
              </dl>
            </>
          ) : trend.error ? (
            <div className="flex flex-1 items-center justify-center">
              <ErrorState onRetry={trend.reload} />
            </div>
          ) : (
            <div className="mt-4 flex flex-1 flex-col gap-4">
              <Skeleton className="h-11 w-52 max-w-full" />
              <Skeleton className="mt-auto h-28" />
            </div>
          )}
        </section>

        <Glass className="flex flex-col pt-4 md:pt-5 xl:order-1 xl:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-1 md:px-5">
            <h2 className="section-title">{t("Penjualan harian", "Daily sales")}</h2>
            {trend.data && trend.data.length >= 2 && (
              <p className="ink-soft flex items-center gap-2 sm:gap-3.5 text-[13px]">
                {salesAvg !== null && salesAvg > 0 && (
                  <span className="inline-flex items-center gap-1 sm:gap-1.5 tabular-nums">
                    <span className="inline-block w-3.5 border-t border-dashed border-[color:var(--ink-faint)]" aria-hidden />
                    <span className="sm:hidden">{t("Hari penuh", "Full-day avg")}</span>
                    <span className="max-sm:hidden">{t("Rata-rata hari penuh", "Full-day avg")}</span>
                    {formatCompactRupiah(Math.round(salesAvg), lang)}
                  </span>
                )}
                <span className="inline-flex items-center gap-1 sm:gap-1.5">
                  <span className="inline-block w-3.5 border-t-2 border-dotted border-[color:var(--chart-1)]" aria-hidden />
                  {t("Hari ini", "Today")}
                </span>
              </p>
            )}
          </div>
          <div className="h-60 w-full shrink-0 md:h-72 xl:h-auto xl:min-h-[19rem] xl:flex-1">
            {trend.loading && !trend.data ? (
              <div className="flex h-full flex-col justify-end px-6 pb-6 pt-4" aria-busy="true">
                <div className="grid h-44 grid-cols-7 items-end gap-3 border-b border-[color:var(--hairline)] pb-3 sm:gap-5">
                  {["h-14", "h-24", "h-20", "h-36", "h-28", "h-32", "h-24"].map((h, i) => (
                    <Skeleton key={i} className={`w-full rounded-t-xl rounded-b-md ${h}`} />
                  ))}
                </div>
                <div className="mt-3 flex justify-between gap-2">
                  {[0, 1, 2, 3, 4].map((i) => (
                    <Skeleton key={i} className="h-2.5 w-10 rounded" />
                  ))}
                </div>
              </div>
            ) : trend.error && !trend.data ? (
              <ErrorState onRetry={trend.reload} />
            ) : trend.data && rangeTotal === 0 && rangeTx === 0 ? (
              <div className="flex h-full items-center justify-center px-4 pb-5">
                <EmptyState
                  icon={<IconChart className="h-5 w-5" />}
                  title={t("Belum ada penjualan di rentang ini", "No sales in this range yet")}
                >
                  {t(
                    "Grafik tren langsung muncul begitu transaksi pertama tercatat dari kasir atau nota kertas.",
                    "The sales curve appears automatically once the first order is recorded at the till or from a paper slip."
                  )}
                </EmptyState>
              </div>
            ) : trend.data ? (
              <div className="h-full px-3 pb-4 pt-2 md:px-5">
                <TrendChart points={trend.data} axis showAverage />
              </div>
            ) : (
              <Skeleton className="mx-6 h-44" />
            )}
          </div>
        </Glass>
      </div>

      <div className="grid items-start gap-[var(--g)] xl:grid-cols-12">
        <section className="group-card min-w-0 xl:col-span-8">
          <PaneHead className="!block">
              <h2 className="flex items-center gap-2 section-title">
                {t("Riwayat transaksi", "Transaction history")}
                {filtered && sales.data && (
                  <span className="pill-quiet tabular-nums">
                    {found} {t("hasil", found === 1 ? "result" : "results")}
                  </span>
                )}
              </h2>
            <p className="ink-soft mt-1 text-[13px]">
              {t(
                "Total tiap struk dan tiap hari di bawah ini adalah yang dibayar pelanggan, sudah termasuk pajak. Uang refund dikurangi di hari uangnya dikembalikan. Tagihan yang dibatalkan sebelum dibayar ikut terlihat, tapi tidak dihitung.",
                "Receipt and daily totals below reflect customer-paid amounts, including tax. Refunds come off on the day the money went back. Bills cancelled before payment are shown but not counted."
              )}
            </p>
            <HistoryFilters
              className="mt-3"
              optionLabel={t("Kasir", "Cashier")}
              options={(staff.data ?? []).map((member) => ({ value: member.id, label: member.name }))}
              value={staffId}
              onValue={onFilter(setStaffId)}
              since={since}
              until={until}
              onRange={(a, b) => {
                setPage(1);
                setSince(a);
                setUntil(b);
              }}
              onReset={() => {
                setPage(1);
                setStaffId("");
                setSince("");
                setUntil("");
              }}
            />
          </PaneHead>
          <TransactionHistory
            orders={sales.data?.rows ?? []}
            cancelled={sales.data?.cancelled}
            days={sales.data?.days}
            details={sales.data?.day_details}
            loading={sales.loading}
            error={sales.error}
            onRetry={sales.reload}
            filtered={filtered}
            onReset={() => {
              setPage(1);
              setStaffId("");
              setSince("");
              setUntil("");
            }}
            tz={tz}
            dayStart={dayStart}
            taxed={Number(pricing.data?.tax_rate ?? 0) > 0}
          />
          {totalPages > 1 && (
            <div className="list-foot !justify-between">
              <button
                className="btn-quiet gap-1 px-3.5 py-2 text-sm"
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
              >
                <IconChevronLeft className="h-4 w-4" /> {t("Lebih baru", "Newer")}
              </button>
              <span className="ink-soft text-sm tabular-nums">
                {page} / {totalPages}
              </span>
              <button
                className="btn-quiet gap-1 px-3.5 py-2 text-sm"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => p + 1)}
              >
                {t("Lebih lama", "Older")} <IconChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
        </section>

        <div className="min-w-0 space-y-[var(--g)] xl:sticky xl:top-6 xl:col-span-4">
          <BackdatedSaleForm
            onRecorded={lookAgain}
          />
          <ReversalPanel tz={tz} dayStart={dayStart} />
        </div>
      </div>
    </div>
  );
}
