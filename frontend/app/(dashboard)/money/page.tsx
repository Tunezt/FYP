"use client";

import { useState } from "react";
import Link from "next/link";
import { useOwnerData } from "@/lib/hooks";
import { formatRupiah } from "@/lib/format";
import { dayLabel, daySubLabel, groupByDay, isRecentDayLabel, timeLabel } from "@/lib/dates";
import { useLang } from "@/lib/i18n";
import type {
  ApprovalRow,
  Business,
  CashMovementRow,
  ExpenseRow,
  Page,
  PnlMonth,
  ReceiptRow,
  ShiftRow,
} from "@/lib/types";
import { DayGroup, EmptyState, ErrorState, Glass, ListSkeleton, Plate, Skeleton } from "@/components/ui";
import { HistoryFilters } from "@/components/HistoryFilters";
import { HelpTip } from "@/components/HelpTip";
import { IconCamera, IconChart, IconChevronLeft, IconChevronRight, IconNote, IconPlus, IconReceipt, IconShield } from "@/components/icons";
import { AddExpenseSheet, expenseCategoriesFor, expenseCategoryLabel, NotaScanButton } from "@/components/ExpenseSheets";
import type { Photo } from "@/lib/photo";
import { Figure } from "@/components/motion";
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
const APPROVAL_LABEL_EN: Record<string, string> = { discount: "discount", void: "void", refund: "refund" };
const ROLE_LABEL: Record<string, string> = { owner: "pemilik", manager: "manajer", staff: "staf" };
const ROLE_LABEL_EN: Record<string, string> = { owner: "owner", manager: "manager", staff: "staff" };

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
  // till-1: recording an expense here, with or without a photo of the nota.
  const [addOpen, setAddOpen] = useState(false);
  const [addPhoto, setAddPhoto] = useState<Photo | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const pnl = useOwnerData<PnlMonth[]>("/api/pnl?months=6");
  const expenses = useOwnerData<Page<ExpenseRow>>(
    `/api/expenses?page=${expensePage}&page_size=20${expenseQuery}`
  );
  const receipts = useOwnerData<Page<ReceiptRow>>("/api/receipts?page=1&page_size=6");
  const shifts = useOwnerData<ShiftRow[]>("/api/shifts?limit=12");
  const cash = useOwnerData<CashMovementRow[]>("/api/cash-movements?limit=200");
  const approvals = useOwnerData<ApprovalRow[]>("/api/approvals?limit=30");
  const business = useOwnerData<Business>("/api/business");
  const tz = business.data?.timezone;
  const dayStart = business.data?.day_start_hour ?? 0;

  const current = pnl.data?.[pnl.data.length - 1];
  const afterSave = (message: string) => {
    setSaved(message);
    window.setTimeout(() => setSaved((m) => (m === message ? null : m)), 6000);
    setExpensePage(1);
    expenses.reload();
    receipts.reload();
    pnl.reload();
  };
  const expenseTotalPages = expenses.data
    ? Math.max(1, Math.ceil(expenses.data.total / expenses.data.page_size))
    : 1;
  const expenseGroups = groupByDay(expenses.data?.rows ?? [], (e) => new Date(e.occurred_at), tz, dayStart, lang);
  const openByDefault = (label: string) => isRecentDayLabel(label);
  const expenseDayOpen = (key: string, label: string) => openExpenseDays[key] ?? openByDefault(label);
  const toggleExpenseDay = (key: string, label: string) =>
    setOpenExpenseDays((o) => ({ ...o, [key]: !(o[key] ?? openByDefault(label)) }));
  const cashKindLabel = isEn ? CASH_KIND_LABEL_EN : CASH_KIND_LABEL;
  const approvalLabel = isEn ? APPROVAL_LABEL_EN : APPROVAL_LABEL;
  const roleLabel = isEn ? ROLE_LABEL_EN : ROLE_LABEL;

  return (
    <div className="animate-fade-up space-y-7">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="page-title">{t("Keuangan", "Finances")}</h1>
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

      <div className="grid gap-4 xl:grid-cols-12 xl:gap-5">
      {/* This month, on the page's one ink pane */}
      <section className="ink-card flex flex-col p-5 md:p-6 xl:col-span-4">
        <h2 className="ink-soft text-sm font-medium">{t("Untung bulan ini", "Profit this month")}</h2>
        {current ? (
          <>
            <p className="figure mt-4 text-[2.5rem] sm:text-[3rem] xl:text-[2.5rem] 2xl:text-[3rem]">
              {current.net < 0 ? "− " : ""}
              <Figure value={Math.abs(current.net)} />
            </p>
            <dl className="mt-auto space-y-0 pt-8 text-sm">
              <div className="flex items-baseline justify-between gap-3 py-2.5">
                <dt className="ink-soft flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full" style={{ background: "var(--glow)" }} aria-hidden />
                  {t("Masuk", "Revenue")}
                </dt>
                <dd className="font-semibold tabular-nums">{formatRupiah(current.revenue)}</dd>
              </div>
              <div className="hairline-t flex items-baseline justify-between gap-3 py-2.5">
                <dt className="ink-soft flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-white/40" aria-hidden />
                  {t("Keluar", "Expenses")}
                </dt>
                <dd className="font-semibold tabular-nums">{formatRupiah(current.expenses)}</dd>
              </div>
            </dl>
          </>
        ) : (
          <div className="mt-4 flex flex-1 animate-pulse flex-col gap-4">
            <span className="h-11 w-56 max-w-full rounded-2xl bg-white/10" />
            <span className="mt-auto h-16 rounded-2xl bg-white/10" />
          </div>
        )}
      </section>

      {/* P&L */}
      <Glass className="px-5 pb-5 pt-5 md:px-6 md:pt-6 xl:col-span-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 section-title">
            {t("Untung / rugi 6 bulan", "6-month profit & loss")}
            <HelpTip title={t("Untung / rugi per bulan", "Monthly profit & loss")}>
              {t(
                "Batang gelap = penjualan; abu-abu = pengeluaran tercatat (manual + hasil foto nota). Angka di bawah tiap bulan = selisihnya. Makin lengkap nota difoto, makin akurat.",
                "Dark bars = sales; grey = recorded expenses (manual + receipt photos). Numbers below each month = net difference. The more receipts you scan, the sharper the picture."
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
        <div className="mt-3 h-64 w-full md:h-72">
          {pnl.data ? (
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
      <section>
        <h2 className="flex items-center gap-2 section-title">
          {t("Shift & kas laci", "Shifts & cash drawer")}
          <HelpTip title={t("Kas seharusnya", "Expected cash")}>
            {t(
              "Modal awal + penjualan tunai − refund tunai + kas masuk − kas keluar. Selisihnya (uang dihitung − kas seharusnya) langsung masuk pembukuan, jadi laporan untung/rugi ikut menghitung kas yang hilang atau lebih.",
              "Opening float + cash sales − cash refunds + cash in − cash out. Any variance (counted − expected) posts straight to the ledger so profit & loss reflects missing or extra cash."
            )}
          </HelpTip>
        </h2>
        {shifts.loading && !shifts.data ? (
          <ListSkeleton rows={3} className="mt-3" />
        ) : shifts.error && !shifts.data ? (
          <Plate className="mt-3">
            <ErrorState onRetry={shifts.reload} />
          </Plate>
        ) : !shifts.data || shifts.data.length === 0 ? (
          <Plate className="mt-3">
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
          </Plate>
        ) : (
          <div className="mt-3 grid gap-4 md:grid-cols-2 xl:grid-cols-3 min-[1640px]:grid-cols-4">
            {shifts.data.map((shift) => {
              const variance = Number(shift.variance ?? 0);
              const open = shift.status === "open";
              const movements = (cash.data ?? []).filter((m) => m.shift_id === shift.id);
              return (
                <Glass key={shift.id} className="px-5 py-4">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="truncate text-sm font-semibold">{shift.staff_name}</p>
                    <p className="ink-faint shrink-0 text-xs">
                      {dayLabel(new Date(shift.opened_at), tz, dayStart, new Date(), lang)} · {timeLabel(new Date(shift.opened_at), tz, lang)}
                      {shift.closed_at ? `–${timeLabel(new Date(shift.closed_at), tz, lang)}` : ""}
                    </p>
                  </div>
                  <dl className="mt-3 space-y-1 text-sm">
                    <div className="flex justify-between">
                      <dt className="ink-soft">{t("Modal awal", "Opening float")}</dt>
                      <dd className="tabular-nums">{formatRupiah(shift.opening_float)}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="ink-soft">{t("Penjualan tunai", "Cash sales")}</dt>
                      <dd className="tabular-nums">+ {formatRupiah(shift.cash_sales)}</dd>
                    </div>
                    {Number(shift.cash_refunds) > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">{t("Refund tunai", "Cash refunds")}</dt>
                        <dd className="tabular-nums">− {formatRupiah(shift.cash_refunds)}</dd>
                      </div>
                    )}
                    {Number(shift.cash_in) > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">{t("Kas masuk", "Cash in")}</dt>
                        <dd className="tabular-nums">+ {formatRupiah(shift.cash_in)}</dd>
                      </div>
                    )}
                    {Number(shift.cash_out) > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">{t("Kas keluar", "Cash out")}</dt>
                        <dd className="tabular-nums">− {formatRupiah(shift.cash_out)}</dd>
                      </div>
                    )}
                    <div className="hairline-t flex justify-between pt-1">
                      <dt className="font-medium">{t("Kas seharusnya", "Expected cash")}</dt>
                      <dd className="font-semibold tabular-nums">{formatRupiah(shift.expected_cash ?? 0)}</dd>
                    </div>
                    {open ? (
                      <p className="ink-faint pt-1 text-xs">{t("Masih buka — belum dihitung.", "Still open — not counted yet.")}</p>
                    ) : (
                      <>
                        <div className="flex justify-between">
                          <dt className="ink-soft">{t("Uang dihitung", "Counted cash")}</dt>
                          <dd className="tabular-nums">{formatRupiah(shift.counted_cash ?? 0)}</dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-medium">{t("Selisih", "Variance")}</dt>
                          <dd
                            className={`font-bold tabular-nums ${
                              variance < 0 ? "text-[color:var(--bad)]" : variance > 0 ? "text-[color:var(--warn)]" : "ink-soft"
                            }`}
                          >
                            {variance === 0
                              ? t("pas", "exact")
                              : `${variance > 0 ? "+ " : "− "}${formatRupiah(Math.abs(variance))}`}
                          </dd>
                        </div>
                      </>
                    )}
                  </dl>
                  {shift.notes && <p className="ink-faint mt-2 text-xs italic">“{shift.notes}”</p>}
                  {movements.length > 0 && (
                    <ul className="hairline-t mt-3 space-y-1 pt-2">
                      {movements.map((m) => (
                        <li key={m.id} className="flex justify-between gap-2 text-xs">
                          <span className="ink-soft truncate">
                            {cashKindLabel[m.kind]}
                            {m.supplier_name ? ` · ${m.supplier_name}` : ""} — {m.reason}
                          </span>
                          <span className="shrink-0 tabular-nums">
                            {m.direction === "in" ? "+ " : "− "}
                            {formatRupiah(m.amount)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Glass>
              );
            })}
          </div>
        )}
      </section>

      {/* Manager overrides (M15-T7) — who authorised what, and for how much */}
      <section>
        <h2 className="flex items-center gap-2 section-title">
          {t("Otorisasi manajer", "Manager overrides")}
          <HelpTip title={t("Kenapa ini dicatat", "Why this is logged")}>
            {t(
              "Batal transaksi, refund dan diskon perlu PIN pemilik atau manajer. Setiap persetujuan dicatat di sini: siapa yang menyetujui, peran dia saat itu, siapa yang minta, dan berapa nilainya. Kalau ada yang tidak kamu kenali, tanyakan hari itu juga.",
              "Voids, refunds, and discounts require an owner or manager PIN. Every approval is logged here: who approved, their role at the time, who requested it, and the amount. If anything looks unfamiliar, ask the same day."
            )}
          </HelpTip>
        </h2>
        {approvals.loading && !approvals.data ? (
          <ListSkeleton rows={3} className="mt-3" />
        ) : (approvals.data ?? []).length === 0 ? (
          <Plate className="mt-3">
            <EmptyState tone="good" icon={<IconShield className="h-5 w-5" />} title={t("Belum ada otorisasi", "No overrides yet")}>
              {t(
                "Belum ada transaksi yang dibatalkan, direfund, atau didiskon dengan PIN. Kalau nanti ada, semuanya muncul di sini.",
                "No transactions have been voided, refunded, or discounted with a PIN yet. Any future approvals will appear here."
              )}
            </EmptyState>
          </Plate>
        ) : (
          <ul className="group-card group-body mt-3">
            {(approvals.data ?? []).map((a) => (
              <li key={a.id} className="list-row" style={{ ["--row-inset" as string]: "5.25rem" }}>
                <span
                  className={`w-16 shrink-0 justify-center ${a.action === "discount" ? "pill-warn" : "pill-bad"}`}
                >
                  {approvalLabel[a.action] ?? a.action}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold">
                    {a.approver_name}
                    <span className="ink-faint font-normal"> ({roleLabel[a.approver_role] ?? a.approver_role})</span>
                  </p>
                  <p className="ink-faint truncate text-xs">
                    {a.requested_by_name ? t(`diminta ${a.requested_by_name} · `, `requested by ${a.requested_by_name} · `) : ""}
                    {dayLabel(new Date(a.created_at), tz, dayStart, new Date(), lang)} {timeLabel(new Date(a.created_at), tz, lang)}
                    {a.note ? ` · “${a.note}”` : ""}
                  </p>
                </div>
                <span className="shrink-0 text-sm font-semibold tabular-nums">
                  {a.amount ? formatRupiah(a.amount) : "—"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="grid gap-8 lg:grid-cols-5">
        {/* Expenses — day-grouped open rows */}
        <section className="lg:col-span-3">
          <h2 className="section-title">
            {t("Pengeluaran", "Expenses")}
            {expensesFiltered && expenses.data && (
              <span className="ink-soft ml-2 text-sm font-medium tabular-nums">
                {t(`${expenses.data.total} hasil`, `${expenses.data.total} ${expenses.data.total === 1 ? "result" : "results"}`)}
              </span>
            )}
          </h2>
          <HistoryFilters
            className="mt-3"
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
          {expenses.loading && !expenses.data ? (
            <ListSkeleton rows={4} withHeader className="mt-3" />
          ) : expenses.error && !expenses.data ? (
            <Plate className="mt-3">
              <ErrorState onRetry={expenses.reload} />
            </Plate>
          ) : !expenses.data || expenses.data.rows.length === 0 ? (
            <Plate className="mt-3">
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
            </Plate>
          ) : (
            <div className="mt-4">
              {expenseGroups.map((group) => {
                const dayTotal = group.rows.reduce((s, r) => s + Number(r.amount), 0);
                return (
                  <DayGroup
                    key={group.key}
                    label={group.label}
                    sub={daySubLabel(group.date, tz, dayStart, new Date(), lang)}
                    meta={`− ${formatRupiah(dayTotal)}`}
                    open={expenseDayOpen(group.key, group.label)}
                    onToggle={() => toggleExpenseDay(group.key, group.label)}
                    count={group.rows.length}
                  >
                      {group.rows.map((expense) => (
                        <li key={expense.id} className="list-row">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">
                              {expense.description || expenseCategoryLabel(expense.category, lang) || t("Pengeluaran", "Expense")}
                            </p>
                            <p className="ink-faint text-xs">
                              {expenseCategoryLabel(expense.category, lang)}
                              {expense.source === "receipt"
                                ? t(" · dari foto nota", " · from receipt photo")
                                : expense.receipt_id
                                  ? t(" · ada foto", " · has photo")
                                  : ""}
                            </p>
                          </div>
                          <span className="shrink-0 text-sm font-semibold tabular-nums">
                            − {formatRupiah(expense.amount)}
                          </span>
                        </li>
                      ))}
                  </DayGroup>
                );
              })}
              {expenseTotalPages > 1 && (
                <div className="mt-4 flex items-center justify-between">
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
            </div>
          )}
        </section>

        {/* Receipts */}
        <section className="lg:col-span-2">
          <h2 className="section-title">{t("Nota terakhir", "Recent receipts")}</h2>
          {receipts.loading && !receipts.data ? (
            <ListSkeleton rows={4} className="mt-3" />
          ) : receipts.error && !receipts.data ? (
            <Plate className="mt-3">
              <ErrorState onRetry={receipts.reload} />
            </Plate>
          ) : !receipts.data || receipts.data.rows.length === 0 ? (
            <Plate className="mt-3">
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
            </Plate>
          ) : (
            <ul className="group-card group-body mt-4">
              {receipts.data.rows.map((receipt) => (
                <li key={receipt.id} className="list-row" style={{ ["--row-inset" as string]: "4.25rem" }}>
                  {receipt.image_signed_url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={receipt.image_signed_url}
                      alt=""
                      className="h-10 w-10 shrink-0 rounded-xl object-cover"
                    />
                  ) : (
                    <span
                      className="surface-inset ink-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                      style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}
                    >
                      <IconReceipt className="h-5 w-5" />
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {receipt.supplier || t("Tanpa nama supplier", "Unknown supplier")}
                    </p>
                    <p className="ink-faint text-xs">
                      {receipt.item_count} {isEn ? (receipt.item_count === 1 ? "item" : "items") : "item"}
                      {receipt.occurred_at &&
                        ` · ${new Date(receipt.occurred_at).toLocaleDateString(isEn ? "en-US" : "id-ID", { day: "numeric", month: "short" })}`}
                    </p>
                  </div>
                  {receipt.total_amount && (
                    <span className="shrink-0 text-sm font-semibold tabular-nums">
                      {formatRupiah(receipt.total_amount)}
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
