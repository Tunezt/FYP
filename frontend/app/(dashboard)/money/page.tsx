"use client";

import { useState } from "react";
import Link from "next/link";
import { lookAgain } from "@/lib/api";
import { useOwnerData } from "@/lib/hooks";
import { formatRupiah } from "@/lib/format";
import { dayLabel, daySubLabel, groupByDay, isRecentDayLabel, shortDateLabel, timeLabel } from "@/lib/dates";
import { useLang } from "@/lib/i18n";
import type {
  ApprovalRow,
  Business,
  CashMovementRow,
  ExpenseRow,
  ExpensesPage,
  Page,
  PnlMonth,
  ReceiptRow,
  ShiftRow,
  ShiftTotals,
} from "@/lib/types";
import { DayGroup, DayList, EmptyState, ErrorState, Glass, ListSkeleton, PaneHead, RowChevron, Skeleton } from "@/components/ui";
import { HistoryFilters } from "@/components/HistoryFilters";
import { HelpTip } from "@/components/HelpTip";
import { IconCamera, IconChart, IconChevronLeft, IconChevronRight, IconNote, IconPlus, IconReceipt, IconShield } from "@/components/icons";
import { AddExpenseSheet, expenseCategoriesFor, expenseCategoryLabel, NotaScanButton } from "@/components/ExpenseSheets";
import { CancelExpenseSheet } from "@/components/CancelExpenseSheet";
import type { Photo } from "@/lib/photo";
import { Figure, PageTitle } from "@/components/motion";
import { PnlBars } from "@/components/charts";

const CASH_KIND_LABEL: Record<CashMovementRow["kind"], string> = {
  cash_in: "Kas masuk",
  petty_cash: "Kas kecil",
  supplier_payment: "Bayar pemasok",
  bank_drop: "Setor bank",
};
const CASH_KIND_LABEL_EN: Record<CashMovementRow["kind"], string> = {
  cash_in: "Cash in",
  petty_cash: "Petty cash",
  supplier_payment: "Supplier payment",
  bank_drop: "Bank drop",
};

const APPROVAL_LABEL: Record<string, string> = { discount: "diskon", void: "batal", refund: "refund" };
// The same colours as the sales history: void red, refund and discount grey.
const APPROVAL_PILL: Record<string, string> = { discount: "pill-quiet", void: "pill-bad", refund: "pill-quiet" };
const APPROVAL_LABEL_EN: Record<string, string> = { discount: "discount", void: "void", refund: "refund" };
const ROLE_LABEL: Record<string, string> = { owner: "pemilik", manager: "manajer", staff: "staf" };
const ROLE_LABEL_EN: Record<string, string> = { owner: "owner", manager: "manager", staff: "staff" };

/** What the drawer was off by. Cash has no sen, so less than one rupiah is exact. */
const cashOff = (s: ShiftRow) => (Math.abs(Number(s.variance ?? 0)) < 1 ? 0 : Number(s.variance));

const SHIFTS_PER_PAGE = 60;
const APPROVALS_MAX = 200;

export default function MoneyPage() {
  const { lang, isEn, t } = useLang();
  const [expensePage, setExpensePage] = useState(1);
  const [category, setCategory] = useState("");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const expenseQuery =
    (category ? `&category=${encodeURIComponent(category)}` : "") +
    (since ? `&since=${since}` : "") +
    (until ? `&until=${until}` : "");
  const expensesFiltered = expenseQuery !== "";
  const onExpenseFilter = (fn: (v: string) => void) => (value: string) => {
    setExpensePage(1);
    fn(value);
  };
  const [openExpenseDays, setOpenExpenseDays] = useState<Record<string, boolean>>({});
  const [shiftFilter, setShiftFilter] = useState<"all" | "variance">("all");
  const [showAllShifts, setShowAllShifts] = useState(false);
  const [shiftPage, setShiftPage] = useState(1);
  const [showAllApprovals, setShowAllApprovals] = useState(false);
  const [showAllExpenseDays, setShowAllExpenseDays] = useState(false);
  // till-1: recording an expense here, with or without a photo of the nota.
  const [addOpen, setAddOpen] = useState(false);
  const [addPhoto, setAddPhoto] = useState<Photo | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<ExpenseRow | null>(null);
  const pnl = useOwnerData<PnlMonth[]>("/api/pnl?months=6");
  const expenses = useOwnerData<ExpensesPage>(
    `/api/expenses?page=${expensePage}&page_size=100${expenseQuery}`
  );
  const receipts = useOwnerData<Page<ReceiptRow>>("/api/receipts?page=1&page_size=6");
  const shifts = useOwnerData<ShiftRow[]>(
    `/api/shifts?limit=${SHIFTS_PER_PAGE}&offset=${(shiftPage - 1) * SHIFTS_PER_PAGE}${shiftFilter === "variance" ? "&off=true" : ""}`
  );
  const shiftTotals = useOwnerData<ShiftTotals>("/api/shifts/summary");
  const approvals = useOwnerData<ApprovalRow[]>(`/api/approvals?limit=${APPROVALS_MAX}`);
  const business = useOwnerData<Business>("/api/business");
  const tz = business.data?.timezone;
  const dayStart = business.data?.day_start_hour ?? 0;

  const current = pnl.data?.[pnl.data.length - 1];
  const marginPct = current && current.revenue > 0 ? (current.net / current.revenue) * 100 : null;
  const shiftRows = shifts.data ?? [];
  const loadedOff = shiftRows.filter((s) => s.status !== "open" && cashOff(s) !== 0);
  // The server counts every shift. Without its count (it is a moment behind) only
  // what is loaded is known, and "all exact" is said only when that is everything.
  const counted = shiftTotals.data;
  const offCount = counted?.off ?? loadedOff.length;
  const anyShort = counted ? counted.short > 0 : loadedOff.some((s) => cashOff(s) < 0);
  const allExact = counted ? counted.closed > 0 && counted.off === 0 : false;
  const shiftCount = counted?.total ?? shiftRows.length;
  const filteredShifts = shiftFilter === "variance" ? loadedOff : shiftRows;
  const INITIAL_SHIFTS = 6;
  const wholeShiftList = showAllShifts || shiftFilter === "variance";
  const visibleShifts = wholeShiftList ? filteredShifts : filteredShifts.slice(0, INITIAL_SHIFTS);
  const moreShifts = shiftFilter === "all" && (shiftCount > INITIAL_SHIFTS || showAllShifts);
  const shiftPages = counted ? Math.max(1, Math.ceil((shiftFilter === "variance" ? offCount : shiftCount) / SHIFTS_PER_PAGE)) : 1;
  const pageShifts = wholeShiftList && shiftPages > 1;
  const chooseShifts = (filter: "all" | "variance") => {
    setShiftFilter(filter);
    setShiftPage(1);
  };
  const approvalRows = approvals.data ?? [];
  const INITIAL_APPROVALS = 6;
  const visibleApprovals = showAllApprovals ? approvalRows : approvalRows.slice(0, INITIAL_APPROVALS);
  const approvalCounts = approvalRows.reduce<Record<string, number>>((acc, a) => {
    acc[a.action] = (acc[a.action] ?? 0) + 1;
    return acc;
  }, {});
  const afterSave = (message: string) => {
    setSaved(message);
    window.setTimeout(() => setSaved((m) => (m === message ? null : m)), 6000);
    setExpensePage(1);
    expenses.reload();
    receipts.reload();
    pnl.reload();
  };
  const afterCancel = (message: string) => {
    setCancelling(null);
    setSaved(message);
    window.setTimeout(() => setSaved((m) => (m === message ? null : m)), 6000);
    lookAgain(); // the month, the drawers and this list all change with it
  };
  const expenseTotalPages = expenses.data
    ? Math.max(1, Math.ceil(expenses.data.total / expenses.data.page_size))
    : 1;
  const expenseGroups = groupByDay(expenses.data?.rows ?? [], (e) => new Date(e.occurred_at), tz, dayStart, lang);
  // A week of days first; the figure in the pane's head always covers them all.
  const INITIAL_EXPENSE_DAYS = 7;
  const visibleExpenseGroups = showAllExpenseDays ? expenseGroups : expenseGroups.slice(0, INITIAL_EXPENSE_DAYS);
  const moreExpenseDays = expenseGroups.length - INITIAL_EXPENSE_DAYS;
  const allExpensesLoaded = expenses.data !== null && expenses.data.rows.length >= expenses.data.total;
  const expenseSum = Number(expenses.data?.amount_total ?? (expenses.data?.rows ?? []).reduce((s, r) => s + Number(r.amount), 0));
  const openByDefault = (label: string) => isRecentDayLabel(label);
  const expenseDayOpen = (key: string, label: string) => openExpenseDays[key] ?? openByDefault(label);
  const toggleExpenseDay = (key: string, label: string) =>
    setOpenExpenseDays((o) => ({ ...o, [key]: !(o[key] ?? openByDefault(label)) }));
  const cashKindLabel = isEn ? CASH_KIND_LABEL_EN : CASH_KIND_LABEL;
  const approvalLabel = isEn ? APPROVAL_LABEL_EN : APPROVAL_LABEL;
  const roleLabel = isEn ? ROLE_LABEL_EN : ROLE_LABEL;

  return (
    <div className="animate-fade-up space-y-[var(--g)]">
      <header className="page-head">
        <PageTitle>{t("Keuangan", "Finances")}</PageTitle>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => {
              setAddPhoto(null);
              setAddOpen(true);
            }}
            className="btn-quiet px-4 py-2.5 text-sm"
          >
            <IconPlus className="h-4 w-4" /> {t("Tambah pengeluaran", "Add expense")}
          </button>
          <NotaScanButton
            onSaved={afterSave}
            onManual={(photo) => {
              setAddPhoto(photo);
              setAddOpen(true);
            }}
          />
        </div>
      </header>
      {saved && (
        <p className="notice notice-good" role="status">
          {saved}
        </p>
      )}
      <AddExpenseSheet open={addOpen} initialPhoto={addPhoto} onClose={() => setAddOpen(false)} onSaved={afterSave} />
      <CancelExpenseSheet expense={cancelling} tz={tz} dayStart={dayStart} onClose={() => setCancelling(null)} onCancelled={afterCancel} />

      <div className="grid gap-[var(--g)] xl:grid-cols-12">
      {/* This month */}
      <section className="glass-card flex flex-col p-4 md:p-5 xl:col-span-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="ink-soft text-sm font-medium">{t("Untung bulan ini", "Profit this month")}</h2>
          {marginPct !== null && (
            <span
              className={`${marginPct >= 0 ? "pill-good" : "pill-bad"} tabular-nums`}
            >
              {t("Margin", "Margin")}{" "}
              {marginPct < 0 ? "−" : ""}
              {isEn ? Math.abs(marginPct).toFixed(1) : Math.abs(marginPct).toFixed(1).replace(".", ",")}%
            </span>
          )}
        </div>
        {current ? (
          <>
            <p className="figure mt-4 text-[2.5rem] sm:text-[3rem] xl:text-[2.5rem] 2xl:text-[3rem]">
              {current.net < 0 ? "− " : ""}
              <Figure value={Math.abs(current.net)} />
            </p>
            <div className="flex flex-1 flex-col pt-6">
              {(current.revenue > 0 || current.expenses > 0) && (() => {
                const total = Math.max(current.revenue, current.expenses, 1);
                const expPct = Math.min(100, Math.round((current.expenses / total) * 100));
                const loss = current.net < 0;
                return (
                  <div>
                    <p className="mb-2.5 text-sm font-medium">
                      {loss
                        ? t("Pengeluaran melebihi pemasukan", "Expenses exceed revenue")
                        : t(
                            `Pengeluaran makan ${current.revenue > 0 ? Math.round((current.expenses / current.revenue) * 100) : 0}% dari pemasukan`,
                            `Expenses take ${current.revenue > 0 ? Math.round((current.expenses / current.revenue) * 100) : 0}% of revenue`
                          )}
                    </p>
                    {/* The filled part is what the sentence names: the share that was spent. */}
                    <div className="h-2 w-full overflow-hidden rounded-full bg-[color:var(--fill)]" aria-hidden>
                      <span
                        className="block h-full rounded-full"
                        style={{
                          width: loss ? "100%" : `${expPct}%`,
                          background: loss ? "var(--bad)" : "var(--chart-out-strong)",
                        }}
                      />
                    </div>
                  </div>
                );
              })()}
              <dl className="mt-auto pt-4 text-sm">
                <div className="flex items-baseline justify-between gap-3 py-3.5">
                  <dt className="ink-soft flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full" style={{ background: "var(--chart-1)" }} aria-hidden />
                    {t("Masuk", "Revenue")}
                  </dt>
                  <dd className="font-semibold tabular-nums">{formatRupiah(current.revenue, lang)}</dd>
                </div>
                <div className="hairline-t flex items-baseline justify-between gap-3 pb-0 pt-3.5">
                  <dt className="ink-soft flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full" style={{ background: "var(--chart-2)" }} aria-hidden />
                    {t("Keluar", "Expenses")}
                  </dt>
                  <dd className="font-semibold tabular-nums">{formatRupiah(current.expenses, lang)}</dd>
                </div>
              </dl>
              {(current.supplier_paid ?? 0) > 0 && (
                <p className="ink-soft mt-3.5 text-[13px] leading-snug">
                  {t(
                    `Bulan ini ${formatRupiah(current.supplier_paid!, lang)} dibayar ke supplier dari laci. Itu baru dihitung sebagai pengeluaran kalau notanya dicatat.`,
                    `This month ${formatRupiah(current.supplier_paid!, lang)} was paid to suppliers from the drawer. It counts as an expense once its receipt is recorded.`
                  )}
                </p>
              )}
            </div>
          </>
        ) : pnl.error && !pnl.loading ? (
          <div className="flex flex-1 items-center justify-center">
            <ErrorState onRetry={pnl.reload} />
          </div>
        ) : (
          <div className="mt-4 flex flex-1 flex-col gap-4">
            <Skeleton className="h-11 w-56 max-w-full" />
            <Skeleton className="mt-auto h-16" />
          </div>
        )}
      </section>

      {/* P&L */}
      <Glass className="p-4 md:p-5 xl:col-span-8">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className="flex items-center gap-2 section-title">
            {t("Untung / rugi 6 bulan", "6-month profit & loss")}
            <HelpTip title={t("Untung / rugi per bulan", "Monthly profit & loss")}>
              {t(
                "Batang hijau = penjualan; abu-abu = pengeluaran tercatat (manual + hasil foto nota). Angka di bawah tiap bulan = selisihnya. Makin lengkap nota difoto, makin akurat.",
                "Green bars = sales; grey = recorded expenses (manual + receipt photos). Numbers below each month = net difference. The more receipts you scan, the sharper the picture."
              )}
            </HelpTip>
          </h2>
          {/* Legend — identity never by color alone (labels beside marks) */}
          <div className="ink-soft flex items-center gap-4 text-xs font-medium">
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--chart-1)" }} />
              {t("Masuk", "Revenue")}
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--chart-2)" }} />
              {t("Keluar", "Expenses")}
            </span>
          </div>
        </div>
        <div className={`mt-3 w-full ${pnl.error && !pnl.data && !pnl.loading ? "min-h-64" : "h-64"}`}>
          {pnl.error && !pnl.data && !pnl.loading ? (
            <div className="flex h-full items-center justify-center">
              <ErrorState onRetry={pnl.reload} />
            </div>
          ) : pnl.data ? (
            pnl.data.every((m) => m.revenue === 0 && m.expenses === 0) ? (
              <div className="flex h-full items-center justify-center">
                <EmptyState
                  icon={<IconChart className="h-5 w-5" />}
                  title={t("Belum ada pemasukan atau pengeluaran", "No revenue or expenses yet")}
                >
                  {t(
                    "Grafik untung/rugi 6 bulan mulai terisi setelah penjualan kasir atau pengeluaran pertama dicatat.",
                    "Your 6-month profit & loss bars appear once sales or expenses are recorded."
                  )}
                </EmptyState>
              </div>
            ) : (
              <PnlBars months={pnl.data} />
            )
          ) : (
            <div className="flex h-full flex-col justify-end pt-4" aria-busy="true">
              <div className="grid h-44 grid-cols-6 items-end gap-4 border-b border-[color:var(--hairline)] pb-3">
                {["h-16", "h-24", "h-20", "h-32", "h-28", "h-36"].map((h, i) => (
                  <div key={i} className="flex items-end justify-center gap-1.5">
                    <Skeleton className={`w-4 rounded-t-md ${h}`} />
                    <Skeleton className="h-12 w-4 rounded-t-md" />
                  </div>
                ))}
              </div>
              <div className="mt-3 grid grid-cols-6 gap-4">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <Skeleton key={i} className="mx-auto h-3 w-8 rounded" />
                ))}
              </div>
            </div>
          )}
        </div>
      </Glass>
      </div>

      {/* Till report (M7-T3) — every closed shift with the sum its count was
          checked against, and the cash that moved through it. */}
      <section className="group-card">
        <PaneHead>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="flex items-center gap-2 section-title">
              {t("Shift & kas laci", "Shifts & cash drawer")}
              <HelpTip title={t("Kas seharusnya", "Expected cash")}>
                {t(
                  "Modal awal + penjualan tunai − refund tunai + kas masuk − kas keluar. Selisihnya (uang dihitung − kas seharusnya) langsung masuk pembukuan, jadi laporan untung/rugi ikut menghitung kas yang hilang atau lebih.",
                  "Opening float + cash sales − cash refunds + cash in − cash out. Any variance (counted − expected) posts straight to the ledger so profit & loss reflects missing or extra cash."
                )}
              </HelpTip>
            </h2>
            {offCount > 0 ? (
              <span className={`${anyShort ? "pill-bad" : "pill-warn"} tabular-nums`}>
                {t(`${offCount} selisih`, `${offCount} ${offCount === 1 ? "variance" : "variances"}`)}
              </span>
            ) : allExact ? (
              <span className="pill-good">{t("semua pas", "all exact")}</span>
            ) : null}
          </div>
          {offCount > 0 && (
            <div className="flex items-center gap-1.5" role="group" aria-label={t("Filter shift", "Filter shifts")}>
              <button
                type="button"
                onClick={() => chooseShifts("all")}
                aria-pressed={shiftFilter === "all"}
                className="choice-chip"
              >
                {t("Semua", "All")}
                <span className="chip-count tabular-nums">{shiftCount}</span>
              </button>
              <button
                type="button"
                onClick={() => chooseShifts("variance")}
                aria-pressed={shiftFilter === "variance"}
                className="choice-chip"
              >
                {t("Ada selisih", "Variances")}
                <span className="chip-count tabular-nums">{offCount}</span>
              </button>
            </div>
          )}
        </PaneHead>
        {shifts.loading && !shifts.data ? (
          <ListSkeleton rows={3} bare />
        ) : shifts.error && !shifts.data ? (
          <ErrorState onRetry={shifts.reload} />
        ) : !shifts.data || (shifts.data.length === 0 && shiftCount === 0) ? (
            <EmptyState
              icon={<IconReceipt className="h-5 w-5" />}
              title={t("Belum ada shift", "No shifts yet")}
              action={
                <Link href="/settings" className="btn-quiet px-4 py-2 text-sm">
                  {t("Siapkan layar kasir", "Set up POS till")}
                </Link>
              }
            >
              {t(
                "Kasir membuka shift dari kios POS dengan modal awal, lalu menghitung uang laci saat tutup. Hasilnya muncul di sini.",
                "Cashiers open a shift on the POS tablet with an opening float and count the drawer at close. Results appear here."
              )}
            </EmptyState>
        ) : (
          <>
          <div className="cells md:grid-cols-2 xl:grid-cols-3">
            {visibleShifts.map((shift) => {
              const variance = cashOff(shift);
              const open = shift.status === "open";
              const movements = shift.movements ?? [];
              const hasFooter = Boolean(shift.notes) || movements.length > 0;
              return (
                <article key={shift.id} className="flex flex-col">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">{shift.staff_name}</p>
                    <p className="ink-faint shrink-0 text-xs tabular-nums">
                      {dayLabel(new Date(shift.opened_at), tz, dayStart, new Date(), lang)} · {timeLabel(new Date(shift.opened_at), tz, lang)}
                      {shift.closed_at ? `–${timeLabel(new Date(shift.closed_at), tz, lang)}` : ""}
                    </p>
                  </div>
                  <dl className="mt-3 space-y-1 text-sm">
                    <div className="flex justify-between gap-3">
                      <dt className="ink-soft">{t("Modal awal", "Opening float")}</dt>
                      <dd className="text-right tabular-nums">{formatRupiah(shift.opening_float, lang)}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="ink-soft">{t("Penjualan tunai", "Cash sales")}</dt>
                      <dd className="text-right tabular-nums">+ {formatRupiah(shift.cash_sales, lang)}</dd>
                    </div>
                    {Number(shift.cash_refunds) > 0 && (
                      <div className="flex justify-between gap-3">
                        <dt className="ink-soft">{t("Refund tunai", "Cash refunds")}</dt>
                        <dd className="text-right tabular-nums">− {formatRupiah(shift.cash_refunds, lang)}</dd>
                      </div>
                    )}
                    {Number(shift.cash_in) > 0 && (
                      <div className="flex justify-between gap-3">
                        <dt className="ink-soft">{t("Kas masuk", "Cash in")}</dt>
                        <dd className="text-right tabular-nums">+ {formatRupiah(shift.cash_in, lang)}</dd>
                      </div>
                    )}
                    {Number(shift.cash_out) > 0 && (
                      <div className="flex justify-between gap-3">
                        <dt className="ink-soft">{t("Kas keluar", "Cash out")}</dt>
                        <dd className="text-right tabular-nums">− {formatRupiah(shift.cash_out, lang)}</dd>
                      </div>
                    )}
                  </dl>
                  <dl className="hairline-t mt-3 space-y-1.5 pt-2.5 text-sm">
                    <div className="flex justify-between gap-3">
                      <dt className="font-medium">{t("Kas seharusnya", "Expected cash")}</dt>
                      <dd className="text-right font-semibold tabular-nums">{formatRupiah(shift.expected_cash ?? 0, lang)}</dd>
                    </div>
                    {open ? (
                      <p className="ink-faint pt-0.5 text-xs">{t("Masih buka — belum dihitung.", "Still open — not counted yet.")}</p>
                    ) : (
                      <>
                        <div className="flex justify-between gap-3">
                          <dt className="ink-soft">{t("Uang dihitung", "Counted cash")}</dt>
                          <dd className="text-right tabular-nums">{formatRupiah(shift.counted_cash ?? 0, lang)}</dd>
                        </div>
                        <div className="flex items-center justify-between gap-3 pt-0.5">
                          <dt className="font-medium">{t("Selisih", "Variance")}</dt>
                          <dd>
                            <span
                              className={`tabular-nums ${
                                variance < 0 ? "pill-bad" : variance > 0 ? "pill-warn" : "pill-good"
                              }`}
                            >
                              {variance === 0
                                ? t("pas", "exact")
                                : `${variance > 0 ? "+ " : "− "}${formatRupiah(Math.abs(variance), lang)}`}
                            </span>
                          </dd>
                        </div>
                      </>
                    )}
                  </dl>
                  {/* The till's own words and cash moves, as plain lines under the sum. */}
                  <div className="mt-auto space-y-1 pt-3 text-[13px] empty:hidden">
                    {shift.notes && <p className="ink-soft italic">“{shift.notes}”</p>}
                    {movements.map((m) => (
                      <div key={m.id} className="flex justify-between gap-3">
                        <span className="ink-soft min-w-0 [overflow-wrap:anywhere]">
                          {cashKindLabel[m.kind]}
                          {m.supplier_name ? ` · ${m.supplier_name}` : ""} — {m.reason}
                        </span>
                        <span className="shrink-0 text-right font-medium tabular-nums">
                          {m.direction === "in" ? "+ " : "− "}
                          {formatRupiah(m.amount, lang)}
                        </span>
                      </div>
                    ))}
                    {!hasFooter && !open && (
                      <p className="ink-faint text-xs">{t("Tanpa catatan kasir", "No cashier note")}</p>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          {pageShifts && (
            <div className="list-foot !justify-between">
              <button
                className="btn-quiet gap-1 px-3 py-1.5 text-sm"
                disabled={shiftPage <= 1 || shifts.loading}
                onClick={() => setShiftPage((p) => p - 1)}
              >
                <IconChevronLeft className="h-4 w-4" /> {t("Lebih baru", "Newer")}
              </button>
              <span className="ink-soft text-sm tabular-nums">
                {shiftPage} / {shiftPages}
              </span>
              <button
                className="btn-quiet gap-1 px-3 py-1.5 text-sm"
                disabled={shiftPage >= shiftPages || shifts.loading}
                onClick={() => setShiftPage((p) => p + 1)}
              >
                {t("Lebih lama", "Older")} <IconChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
          {moreShifts && (
            <div className="list-foot flex-wrap">
              <button
                type="button"
                onClick={() => {
                  setShowAllShifts((s) => !s);
                  setShiftPage(1);
                }}
                className="chip-btn"
              >
                {showAllShifts
                  ? t("Tampilkan lebih sedikit", "Show fewer")
                  : t(`Lihat semua shift (${shiftCount})`, `Show all shifts (${shiftCount})`)}
              </button>
            </div>
          )}
          </>
        )}
      </section>

      {/* Manager overrides (M15-T7) — who authorised what, and for how much */}
      <section className="group-card !mt-[var(--g)]">
        <PaneHead className="!justify-start !gap-x-2">
          <h2 className="flex items-center gap-2 section-title">
            {t("Otorisasi manajer", "Manager overrides")}
            <HelpTip title={t("Kenapa ini dicatat", "Why this is logged")}>
              {t(
                "Batal transaksi, refund dan diskon perlu PIN pemilik atau manajer. Setiap persetujuan dicatat di sini: siapa yang menyetujui, peran dia saat itu, siapa yang minta, dan berapa nilainya. Kalau ada yang tidak kamu kenali, tanyakan hari itu juga.",
                "Voids, refunds, and discounts require an owner or manager PIN. Every approval is logged here: who approved, their role at the time, who requested it, and the amount. If anything looks unfamiliar, ask the same day."
              )}
            </HelpTip>
          </h2>
          {approvalRows.length > 0 && (
            <>
              <span className="pill-quiet tabular-nums">
                {approvalRows.length >= APPROVALS_MAX ? t(`${APPROVALS_MAX} terakhir`, `latest ${APPROVALS_MAX}`) : approvalRows.length}
              </span>
              <span className="ink-soft text-[13px] font-medium tabular-nums">
                {Object.entries(approvalCounts)
                  .map(([k, n]) => `${n} ${approvalLabel[k] ?? k}`)
                  .join(" · ")}
              </span>
            </>
          )}
        </PaneHead>
        {approvals.loading && !approvals.data ? (
          <ListSkeleton rows={3} bare />
        ) : approvals.error && !approvals.data ? (
          <ErrorState onRetry={approvals.reload} />
        ) : approvalRows.length === 0 ? (
            <EmptyState tone="good" icon={<IconShield className="h-5 w-5" />} title={t("Belum ada otorisasi", "No overrides yet")}>
              {t(
                "Belum ada transaksi yang dibatalkan, direfund, atau didiskon dengan PIN. Kalau nanti ada, semuanya muncul di sini.",
                "No transactions have been voided, refunded, or discounted with a PIN yet. Any future approvals will appear here."
              )}
            </EmptyState>
        ) : (
          <>
            <ul className="group-body">
              {visibleApprovals.map((a) => (
                <li key={a.id} className="list-row" style={{ ["--row-inset" as string]: "5.75rem" }}>
                  <span
                    className={`w-16 shrink-0 justify-center ${APPROVAL_PILL[a.action] ?? "pill-quiet"}`}
                  >
                    {approvalLabel[a.action] ?? a.action}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold [overflow-wrap:anywhere]">
                      {a.approver_name}
                      <span className="ink-faint font-normal"> ({roleLabel[a.approver_role] ?? a.approver_role})</span>
                    </p>
                    <p className="ink-soft text-xs [overflow-wrap:anywhere]">
                      {a.requested_by_name ? t(`diminta ${a.requested_by_name} · `, `requested by ${a.requested_by_name} · `) : ""}
                      {dayLabel(new Date(a.created_at), tz, dayStart, new Date(), lang)} {timeLabel(new Date(a.created_at), tz, lang)}
                      {a.note ? <span className="hidden sm:inline">{` · “${a.note}”`}</span> : ""}
                    </p>
                    {/* On a phone the reason has a line of its own: it is what the owner came to read. */}
                    {a.note && (
                      <p className="ink-soft mt-0.5 text-xs [overflow-wrap:anywhere] sm:hidden">“{a.note}”</p>
                    )}
                  </div>
                  <span className="shrink-0 text-right text-sm font-semibold tabular-nums">
                    {a.amount ? formatRupiah(a.amount, lang) : "—"}
                  </span>
                </li>
              ))}
            </ul>
            {approvalRows.length > INITIAL_APPROVALS && (
              <div className="list-foot">
                <button
                  type="button"
                  onClick={() => setShowAllApprovals((s) => !s)}
                  className="chip-btn"
                >
                  {showAllApprovals
                    ? t("Tampilkan lebih sedikit", "Show fewer")
                    : t(`Lihat semua (${approvalRows.length})`, `Show all (${approvalRows.length})`)}
                </button>
              </div>
            )}
          </>
        )}
      </section>

      <div className="grid items-start gap-[var(--g)] lg:grid-cols-12">
        {/* Expenses — day-grouped open rows */}
        <section className="group-card min-w-0 lg:col-span-7">
          <PaneHead>
          <h2 className="section-title">
            {t("Pengeluaran", "Expenses")}
            {expensesFiltered && expenses.data && (
              <span className="ink-soft ml-2 text-sm font-medium tabular-nums">
                {t(`${expenses.data.total} hasil`, `${expenses.data.total} ${expenses.data.total === 1 ? "result" : "results"}`)}
              </span>
            )}
          </h2>
          {expenses.data && expenses.data.rows.length > 0 && (allExpensesLoaded || expenses.data.amount_total !== undefined) && (
            <p className="ink-soft text-[13px] font-medium tabular-nums">
              {allExpensesLoaded
                ? t(`Total ${expenseGroups.length} hari`, `${expenseGroups.length} ${expenseGroups.length === 1 ? "day" : "days"} total`)
                : t(`Total ${expenses.data.counted ?? expenses.data.total} pengeluaran`, `${expenses.data.counted ?? expenses.data.total} expenses total`)}
              <span className="ml-2 text-sm font-semibold text-[color:var(--ink)]">− {formatRupiah(expenseSum, lang)}</span>
            </p>
          )}
          <HistoryFilters
            className="w-full"
            optionLabel={t("Jenis", "Category")}
            options={expenseCategoriesFor(lang)}
            value={category}
            onValue={onExpenseFilter(setCategory)}
            since={since}
            until={until}
            onRange={(a, b) => {
              setExpensePage(1);
              setSince(a);
              setUntil(b);
            }}
            onReset={() => {
              setExpensePage(1);
              setCategory("");
              setSince("");
              setUntil("");
            }}
          />
          </PaneHead>
          {expenses.loading && !expenses.data ? (
            <ListSkeleton rows={4} bare />
          ) : expenses.error && !expenses.data ? (
              <ErrorState onRetry={expenses.reload} />
          ) : !expenses.data || expenses.data.rows.length === 0 ? (
              <EmptyState
                icon={<IconNote className="h-5 w-5" />}
                title={
                  expensesFiltered
                    ? t("Tidak ada pengeluaran yang cocok", "No matching expenses")
                    : t("Belum ada pengeluaran", "No expenses yet")
                }
                action={
                  expensesFiltered ? (
                    <button
                      type="button"
                      onClick={() => {
                        setExpensePage(1);
                        setCategory("");
                        setSince("");
                        setUntil("");
                      }}
                      className="btn-quiet px-4 py-2 text-sm"
                    >
                      {t("Reset saringan", "Reset filters")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setAddPhoto(null);
                        setAddOpen(true);
                      }}
                      className="btn-accent px-4 py-2 text-sm"
                    >
                      <IconPlus className="h-4 w-4" />
                      {t("Tambah pengeluaran", "Add expense")}
                    </button>
                  )
                }
              >
                {expensesFiltered ? (
                  t("Coba ubah tanggal atau pilih jenis lain.", "Try changing the dates or picking another category.")
                ) : (
                  t(
                    "Foto nota belanja untuk diisi otomatis, atau catat manual langsung dari sini. Semua masuk pembukuan.",
                    "Scan a supplier bill to extract it automatically, or add an expense manually. Everything posts to your books."
                  )
                )}
              </EmptyState>
          ) : (
            <>
              <DayList>
              {visibleExpenseGroups.map((group) => {
                const dayTotal = Number(expenses.data?.days?.[group.key]?.total ?? group.rows.reduce((s, r) => s + Number(r.amount), 0));
                return (
                  <DayGroup
                    key={group.key}
                    label={group.label}
                    sub={daySubLabel(group.date, tz, dayStart, new Date(), lang)}
                    meta={`− ${formatRupiah(dayTotal, lang)}`}
                    open={expenseDayOpen(group.key, group.label)}
                    onToggle={() => toggleExpenseDay(group.key, group.label)}
                    count={expenses.data?.days?.[group.key]?.count ?? group.rows.length}
                  >
                      {group.rows.map((expense) => {
                        const back = Number(expense.amount) < 0;
                        const gone = Boolean(expense.cancelled_at) && !back;
                        const when = expense.cancelled_at ? new Date(expense.cancelled_at) : null;
                        const whenDay = when ? dayLabel(when, tz, dayStart, new Date(), lang).replace(/^[A-Z]/, (c) => c.toLowerCase()) : "";
                        const body = (
                          <>
                            <div className="min-w-0 flex-1">
                              <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm font-medium">
                                <span className={`min-w-0 [overflow-wrap:anywhere] ${gone || back ? "ink-soft" : ""}`}>
                                  {expense.description || expenseCategoryLabel(expense.category, lang) || t("Pengeluaran", "Expense")}
                                </span>
                                {gone && <span className="pill-bad">{t("dibatalkan", "cancelled")}</span>}
                              </p>
                              <p className="ink-faint text-xs">
                                {back && when
                                  ? t(
                                      `dibatalkan ${whenDay} ${timeLabel(when, tz, lang)}`,
                                      `cancelled ${whenDay} ${timeLabel(when, tz, lang)}`
                                    )
                                  : expenseCategoryLabel(expense.category, lang)}
                                {back
                                  ? ""
                                  : expense.source === "receipt"
                                    ? t(" · dari foto nota", " · from receipt photo")
                                    : expense.receipt_id
                                      ? t(" · ada foto", " · has photo")
                                      : ""}
                              </p>
                            </div>
                            <span
                              className={`shrink-0 text-sm font-semibold tabular-nums ${gone ? "ink-faint line-through" : back ? "ink-soft" : ""}`}
                            >
                              {back ? "+" : "−"} {formatRupiah(Math.abs(Number(expense.amount)), lang)}
                            </span>
                          </>
                        );
                        return expense.can_cancel ? (
                          <li key={expense.id}>
                            <button type="button" onClick={() => setCancelling(expense)} aria-haspopup="dialog" className="list-row list-row-action">
                              {body}
                              <RowChevron />
                            </button>
                          </li>
                        ) : (
                          <li key={expense.id} className="list-row row-plain">
                            {body}
                          </li>
                        );
                      })}
                  </DayGroup>
                );
              })}
              </DayList>
              {moreExpenseDays > 0 && (
                <div className="list-foot">
                  <button type="button" className="chip-btn" onClick={() => setShowAllExpenseDays((v) => !v)}>
                    {showAllExpenseDays
                      ? t("Tampilkan 7 hari saja", "Show 7 days only")
                      : t(
                          `Masih ada ${moreExpenseDays} hari lagi, lihat semua`,
                          `${moreExpenseDays} more ${moreExpenseDays === 1 ? "day" : "days"}, show all`
                        )}
                  </button>
                </div>
              )}
              {expenseTotalPages > 1 && (
                <div className="list-foot !justify-between">
                  <button
                    className="btn-quiet gap-1 px-3 py-1.5 text-sm"
                    disabled={expensePage <= 1}
                    onClick={() => setExpensePage((p) => p - 1)}
                  >
                    <IconChevronLeft className="h-4 w-4" /> {t("Lebih baru", "Newer")}
                  </button>
                  <span className="ink-soft text-sm tabular-nums">
                    {expensePage} / {expenseTotalPages}
                  </span>
                  <button
                    className="btn-quiet gap-1 px-3 py-1.5 text-sm"
                    disabled={expensePage >= expenseTotalPages}
                    onClick={() => setExpensePage((p) => p + 1)}
                  >
                    {t("Lebih lama", "Older")} <IconChevronRight className="h-4 w-4" />
                  </button>
                </div>
              )}
            </>
          )}
        </section>

        {/* Receipts */}
        <section className="group-card !mt-0 min-w-0 lg:sticky lg:top-6 lg:col-span-5">
          <PaneHead className="!justify-start !gap-x-2">
            <h2 className="section-title">{t("Nota terakhir", "Recent receipts")}</h2>
            {receipts.data && receipts.data.total > 0 && (
              <span className="pill-quiet tabular-nums">{receipts.data.total}</span>
            )}
          </PaneHead>
          {receipts.loading && !receipts.data ? (
            <ListSkeleton rows={4} bare />
          ) : receipts.error && !receipts.data ? (
              <ErrorState onRetry={receipts.reload} />
          ) : !receipts.data || receipts.data.rows.length === 0 ? (
              <EmptyState
                icon={<IconCamera className="h-5 w-5" />}
                title={t("Belum ada nota", "No receipts yet")}
                action={
                  <button
                    type="button"
                    onClick={() => {
                      setAddPhoto(null);
                      setAddOpen(true);
                    }}
                    className="btn-quiet px-4 py-2 text-sm"
                  >
                    <IconPlus className="h-4 w-4" />
                    {t("Catat manual", "Add manually")}
                  </button>
                }
              >
                {t(
                  "Nota yang difoto di sini atau lewat WhatsApp tampil di sini lengkap dengan hasil bacaannya.",
                  "Supplier bills photographed here or sent via WhatsApp appear here with their extracted details."
                )}
              </EmptyState>
          ) : (
            <ul className="group-body pb-1.5">
              {receipts.data.rows.map((receipt) => (
                <li key={receipt.id} className="list-row" style={{ ["--row-inset" as string]: "4.25rem" }}>
                  <ReceiptThumb src={receipt.image_signed_url} />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium [overflow-wrap:anywhere]">
                      {receipt.supplier || t("Tanpa nama supplier", "Unknown supplier")}
                    </p>
                    <p className="ink-faint text-xs">
                      {receipt.item_count} {isEn ? (receipt.item_count === 1 ? "item" : "items") : "item"}
                      {receipt.occurred_at &&
                        ` · ${shortDateLabel(new Date(receipt.occurred_at), tz, lang)}`}
                    </p>
                    {receipt.image_unreachable && (
                      <p className="ink-faint text-xs">{t("Foto belum bisa dibuka, coba lagi nanti", "Photo can't be opened now, try again later")}</p>
                    )}
                  </div>
                  {receipt.total_amount && (
                    <span className="shrink-0 text-sm font-semibold tabular-nums">
                      {formatRupiah(receipt.total_amount, lang)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function ReceiptThumb({ src }: { src: string | null }) {
  const [failed, setFailed] = useState(false);
  if (src && !failed) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={src}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
        className="h-10 w-10 shrink-0 rounded-xl object-cover"
        style={{ boxShadow: "0 0 0 1px var(--hairline)" }}
      />
    );
  }
  return (
    <span
      className="surface-inset ink-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
      style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}
      aria-hidden
    >
      <IconReceipt className="h-5 w-5" />
    </span>
  );
}
