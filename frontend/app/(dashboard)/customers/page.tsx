"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { DateRangePicker } from "@/components/DateRangePicker";
import { Select } from "@/components/Select";
import { changesOnly, useSeen } from "@/lib/changes";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { formatCompactRupiah, formatQty, formatRupiah, initials } from "@/lib/format";
import { dayLabel } from "@/lib/dates";
import { useLang, type Lang } from "@/lib/i18n";
import { todayIso } from "@/lib/photo";
import { askFirst, sameDraft } from "@/lib/unsaved";
import type { Business, CustomerRow, Page, PointsMovementRow } from "@/lib/types";
import { EmptyState, ErrorState, Glass, Sheet, Skeleton } from "@/components/ui";
import { HelpTip } from "@/components/HelpTip";
import { PageTitle } from "@/components/motion";
import { FormHint } from "@/components/FormHint";
import { SaveError, useSaveErrorText } from "@/components/SaveError";
import { IconChevronLeft, IconChevronRight, IconPlus, IconSearch, IconUsers } from "@/components/icons";

function prettyBirthday(isoDate: string, lang: Lang): string {
  const [, m, d] = isoDate.split("-").map(Number);
  if (!m || !d) return isoDate;
  return new Date(2000, m - 1, d).toLocaleDateString(lang === "en" ? "en-GB" : "id-ID", {
    day: "numeric",
    month: "short",
  });
}

type Draft = { name: string; phone: string; address: string; birthday: string; notes: string };
const EMPTY: Draft = { name: "", phone: "", address: "", birthday: "", notes: "" };

function prettyPhone(p: string | null): string {
  if (!p) return "—";
  // 6281234567890 → 0812-3456-7890 for reading; the API keeps the international form.
  const local = p.startsWith("62") ? "0" + p.slice(2) : p;
  return local.replace(/(\d{4})(\d{4})(\d+)/, "$1-$2-$3");
}

export default function CustomersPage() {
  const { lang, isEn, t } = useLang();
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [showInactive, setShowInactive] = useState(false);
  const [sortBy, setSortBy] = useState<"name" | "spent" | "points" | "visits" | "recent">("name");
  const customers = useOwnerData<Page<CustomerRow>>(
    `/api/customers?q=${encodeURIComponent(q)}&page=${page}&page_size=30&include_inactive=${showInactive}&sort=${sortBy}`
  );
  const business = useOwnerData<Business>("/api/business");
  const mutate = useOwnerMutation();
  const tz = business.data?.timezone;
  const dayStart = business.data?.day_start_hour ?? 0;

  const [editing, setEditing] = useState<CustomerRow | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [was, setWas] = useState<Draft>(EMPTY); // as the sheet opened
  const seen = useSeen();
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  // Points (M8-T2): history of the customer being edited, and a manual adjustment.
  const editingId = editing && editing !== "new" ? editing.id : null;
  const history = useOwnerData<PointsMovementRow[]>(editingId ? `/api/customers/${editingId}/points?limit=20` : null);
  const [adjust, setAdjust] = useState({ delta: "", notes: "" });
  const [adjustBusy, setAdjustBusy] = useState(false);
  const [adjustError, setAdjustError] = useState<string | null>(null);
  const errorText = useSaveErrorText();

  async function saveAdjust() {
    if (!editingId || !Number(adjust.delta)) return;
    setAdjustBusy(true);
    setError(null);
    setAdjustError(null);
    try {
      await mutate(`/api/customers/${editingId}/points/adjust`, { points_delta: Number(adjust.delta), notes: adjust.notes.trim() || null });
      setAdjust({ delta: "", notes: "" });
      history.reload();
      customers.reload();
    } catch (e: unknown) {
      setAdjustError(errorText(e));
    } finally {
      setAdjustBusy(false);
    }
  }

  function open(c: CustomerRow | "new") {
    setEditing(c);
    setSubmitted(false);
    setError(null);
    setAdjustError(null);
    setAdjust({ delta: "", notes: "" });
    const now =
      c === "new"
        ? EMPTY
        : { name: c.name, phone: c.phone ?? "", address: c.address ?? "", birthday: c.birthday ?? "", notes: c.notes ?? "" };
    setDraft(now);
    setWas(now);
    seen.forget();
  }

  const pointsTyped = adjust.delta !== "" || adjust.notes.trim() !== "";
  const dirty = !sameDraft(draft, was) || pointsTyped;

  async function save() {
    if (draft.name.trim() && pointsTyped) {
      setAdjustError(t("Poin ini belum diterapkan. Tekan Terapkan dulu, atau kosongkan.", "These points are not applied yet. Tap Apply first, or clear them."));
      return;
    }
    if (!draft.name.trim()) {
      setSubmitted(true);
      nameRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    setAdjustError(null);
    const bodyOf = (d: Draft) => ({
      name: d.name.trim(),
      phone: d.phone.trim(),
      address: d.address.trim() || null,
      birthday: d.birthday || null,
      notes: d.notes.trim() || null,
    });
    try {
      if (editing === "new") await mutate("/api/customers", bodyOf(draft));
      else if (editing) await mutate(`/api/customers/${editing.id}`, changesOnly(bodyOf(was), bodyOf(draft), seen.over(editing)), "PATCH");
      setSubmitted(false);
      setEditing(null);
      customers.reload();
    } catch (e: unknown) {
      seen.learn(e);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleActive(c: CustomerRow) {
    setBusy(true);
    setError(null);
    setAdjustError(null);
    try {
      await mutate(`/api/customers/${c.id}`, { is_active: !c.is_active }, "PATCH");
      setSubmitted(false);
      setEditing(null);
      customers.reload();
    } catch (e: unknown) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const totalPages = customers.data ? Math.max(1, Math.ceil(customers.data.total / customers.data.page_size)) : 1;
  // Fewer customers than before (one switched off, a list narrowed): not an empty page past the end.
  useEffect(() => {
    if (customers.data && !customers.loading && page > totalPages) setPage(totalPages);
  }, [customers.data, customers.loading, page, totalPages]);
  const sortedRows = useMemo(() => {
    const rows = [...(customers.data?.rows ?? [])];
    if (sortBy === "spent") return rows.sort((a, b) => Number(b.total_spent) - Number(a.total_spent));
    if (sortBy === "points") return rows.sort((a, b) => b.points_balance - a.points_balance);
    if (sortBy === "visits") return rows.sort((a, b) => b.visits - a.visits);
    if (sortBy === "recent") {
      return rows.sort((a, b) => (b.last_visit ? Date.parse(b.last_visit) : 0) - (a.last_visit ? Date.parse(a.last_visit) : 0));
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name, isEn ? "en" : "id"));
  }, [customers.data?.rows, sortBy, isEn]);
  const fullListLoaded = Boolean(customers.data && !q && customers.data.rows.length === customers.data.total && customers.data.total > 0);
  const totalSpentAll = fullListLoaded
    ? (customers.data?.rows ?? []).reduce((s, c) => s + Number(c.total_spent), 0)
    : 0;
  const liveEditing = editing && editing !== "new"
    ? (customers.data?.rows ?? []).find((c) => c.id === editing.id) ?? editing
    : editing;
  const pointReasonLabel: Record<PointsMovementRow["reason"], string> = isEn
    ? { earn: "earned", redeem: "redeemed", adjust: "adjustment", reversal: "reversed", expire: "expired" }
    : { earn: "dapat", redeem: "dipakai", adjust: "penyesuaian", reversal: "dibatalkan", expire: "kedaluwarsa" };

  return (
    <div className="animate-fade-up space-y-[var(--g)]">
      <header className="page-head">
        <div>
          <div className="flex items-center gap-1.5">
            <PageTitle>{t("Pelanggan", "Customers")}</PageTitle>
            <HelpTip title={t("Pelanggan", "Customers")}>
              {t(
                "Nomor HP adalah kuncinya — satu nomor satu pelanggan, dan nanti jadi tujuan poin dan promo lewat WhatsApp. Kunjungan dan belanja dihitung dari transaksi yang dikaitkan di kasir.",
                "Phone number is the key — one number per customer, used for loyalty points and WhatsApp promos. Visits and spend come from transactions linked at the till."
              )}
            </HelpTip>
          </div>
          {customers.data && (
            <p className="ink-soft mt-[7px] text-sm tabular-nums">
              {formatQty(customers.data.total, lang)} {isEn ? (customers.data.total === 1 ? "customer" : "customers") : "pelanggan"}
              {fullListLoaded && totalSpentAll > 0 && (
                <>
                  {" · "}
                  {t("total belanja", "total spent")}{" "}
                  <span className="font-medium text-[color:var(--ink)]">{formatRupiah(totalSpentAll, lang)}</span>
                </>
              )}
            </p>
          )}
        </div>
        <button onClick={() => open("new")} className="btn-accent px-4 py-2.5 text-sm">
          <IconPlus className="h-4 w-4" /> {t("Tambah pelanggan", "Add customer")}
        </button>
      </header>

      <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
        <div className="relative w-full sm:max-w-xs">
          <IconSearch className="ink-faint pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2" />
          <input
            className="control-field cursor-text pl-10"
            type="search"
            aria-label={t("Cari pelanggan", "Search customers")}
            placeholder={t("Cari nama atau nomor HP", "Search name or phone")}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
          />
        </div>
        <Select
          allowEmpty={false}
          ariaLabel={t("Urutkan pelanggan", "Sort customers")}
          value={sortBy}
          onChange={(v) => {
            setSortBy(v as typeof sortBy);
            setPage(1);
          }}
          className="w-44"
          options={[
            { value: "name", label: t("Nama A–Z", "Name A–Z") },
            { value: "spent", label: t("Belanja tertinggi", "Highest spend") },
            { value: "visits", label: t("Paling sering", "Most visits") },
            { value: "points", label: t("Poin terbanyak", "Most points") },
            { value: "recent", label: t("Terakhir datang", "Most recent") },
          ]}
        />
        <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-sm font-medium xl:relative xl:min-h-0 xl:after:absolute xl:after:-inset-y-3 xl:after:inset-x-0 xl:after:content-['']">
          <input
            type="checkbox"
            checked={showInactive}
            onChange={(e) => {
              setShowInactive(e.target.checked);
              setPage(1);
            }}
          />
          {t("Tampilkan yang nonaktif", "Show inactive")}
        </label>
      </div>

      {customers.loading && !customers.data ? (
        <ul className="grid gap-[var(--g)] md:grid-cols-2 xl:grid-cols-3 min-[1640px]:grid-cols-4" aria-busy="true">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <li key={i} className="glass-card space-y-4 px-4 py-4 md:px-5">
              <div className="flex items-center gap-3">
                <Skeleton className="h-10 w-10 rounded-full" />
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-3.5 w-28 rounded-lg" />
                  <Skeleton className="h-3 w-24 rounded-lg" />
                </div>
              </div>
              <div className="hairline-t grid grid-cols-2 gap-3 pt-3">
                <Skeleton className="h-7 w-16 rounded-lg" />
                <Skeleton className="h-7 w-16 rounded-lg" />
              </div>
            </li>
          ))}
        </ul>
      ) : customers.error && !customers.data ? (
        <Glass>
          <ErrorState onRetry={customers.reload} />
        </Glass>
      ) : !customers.data || customers.data.rows.length === 0 ? (
        <Glass>
          <EmptyState
            icon={<IconUsers className="h-5 w-5" />}
            title={q ? t("Tidak ketemu", "No matches") : t("Belum ada pelanggan", "No customers yet")}
            action={
              q ? (
                <button
                  type="button"
                  onClick={() => {
                    setQ("");
                    setPage(1);
                  }}
                  className="btn-quiet px-4 py-2 text-sm"
                >
                  {t("Hapus pencarian", "Clear search")}
                </button>
              ) : (
                <button type="button" onClick={() => open("new")} className="btn-accent px-5 py-2.5 text-sm">
                  <IconPlus className="h-4 w-4" />
                  {t("Tambah pelanggan pertama", "Add first customer")}
                </button>
              )
            }
          >
            {q
              ? t("Coba nama lain atau sebagian nomor HP.", "Try another name or part of the phone number.")
              : t(
                  "Kasir bisa mengaitkan pelanggan saat bayar untuk mengumpulkan poin, atau tambahkan langsung di sini.",
                  "Cashiers can link a customer at checkout to collect loyalty points, or add one right here."
                )}
          </EmptyState>
        </Glass>
      ) : (
        <>
          <ul className="grid gap-[var(--g)] md:grid-cols-2 xl:grid-cols-3 min-[1640px]:grid-cols-4">
            {sortedRows.map((c) => (
              <li key={c.id} className="min-w-0">
                <Glass className={`flex h-full flex-col px-4 py-3.5 md:px-5 ${c.is_active ? "" : "opacity-70"}`}>
                  <div className="flex items-start gap-3">
                    <span
                      className="surface-inset ink-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold"
                      style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}
                    >
                      {initials(c.name)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-[15px] font-semibold leading-snug ${c.is_active ? "" : "ink-soft"}`}>
                        <span className="min-w-0 [overflow-wrap:anywhere]">{c.name}</span>
                        {!c.is_active && <span className="pill-quiet shrink-0">{t("nonaktif", "inactive")}</span>}
                      </p>
                      <p className="ink-soft text-xs tabular-nums">{prettyPhone(c.phone)}</p>
                    </div>
                    <button onClick={() => open(c)} className="chip-btn shrink-0">
                      {t("Ubah", "Edit")}
                    </button>
                  </div>
                  <dl className="hairline-t mt-2.5 grid grid-cols-2 gap-x-4 gap-y-2 pt-2.5 text-xs">
                    <div>
                      <dt className="ink-faint">{t("Belanja", "Total spent")}</dt>
                      <dd className="mt-0.5 text-sm font-semibold tabular-nums">
                        {formatRupiah(c.total_spent, lang)}
                        {c.visits > 0 && Number(c.total_spent) > 0 && (
                          <span className="ink-faint ml-1 text-[12px] font-normal">
                            · ~{formatCompactRupiah(Math.round(Number(c.total_spent) / c.visits), lang)}/{t("dtg", "visit")}
                          </span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="ink-faint">{t("Poin", "Points")}</dt>
                      <dd className="mt-0.5 text-sm font-semibold tabular-nums" style={c.points_balance < 0 ? { color: "var(--bad)" } : undefined}>
                        {formatQty(c.points_balance, lang)}
                      </dd>
                    </div>
                    <div>
                      <dt className="ink-faint">{t("Kunjungan", "Visits")}</dt>
                      <dd className="mt-0.5 text-sm font-semibold tabular-nums">{formatQty(c.visits, lang)}×</dd>
                    </div>
                    <div>
                      <dt className="ink-faint">{t("Terakhir", "Last visit")}</dt>
                      <dd className="mt-0.5 text-sm font-semibold">{c.last_visit ? dayLabel(new Date(c.last_visit), tz, dayStart, new Date(), lang) : "—"}</dd>
                    </div>
                  </dl>
                  {(c.address || c.birthday || c.notes) && (
                    <p className="hairline-t ink-faint mt-2.5 line-clamp-2 pt-2 text-xs leading-snug">
                      {[
                        c.address,
                        c.birthday
                          ? t(
                              `ulang tahun ${prettyBirthday(c.birthday, lang)}`,
                              `birthday ${prettyBirthday(c.birthday, lang)}`
                            )
                          : null,
                        c.notes,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  )}
                </Glass>
              </li>
            ))}
          </ul>
          {totalPages > 1 && (
            <div className="flex items-center justify-between">
              <button className="btn-quiet gap-1 px-3.5 py-2 text-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                <IconChevronLeft className="h-4 w-4" /> {t("Sebelumnya", "Previous")}
              </button>
              <span className="ink-soft text-sm tabular-nums">
                {page} / {totalPages}
              </span>
              <button className="btn-quiet gap-1 px-3.5 py-2 text-sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
                {t("Berikutnya", "Next")} <IconChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
        </>
      )}

      <Sheet
        open={editing !== null}
        dirty={!busy && !adjustBusy && dirty}
        title={editing === "new" ? t("Pelanggan baru", "New customer") : t("Ubah pelanggan", "Edit customer")}
        onClose={() => !busy && !adjustBusy && setEditing(null)}
        footer={
          editing ? (
            <div>
              {error && (
                <p className="notice notice-bad mb-3" role="alert">
                  {error}
                </p>
              )}
              <div className="flex flex-col-reverse gap-2 sm:flex-row">
                <button
                  onClick={save}
                  disabled={busy}
                  data-incomplete={(!draft.name.trim() ? "true" : undefined)}
                  className="btn-accent flex-1 py-3"
                >
                  {busy ? t("Menyimpan…", "Saving…") : t("Simpan", "Save")}
                </button>
                {editing !== "new" && (
                  <button
                    onClick={() => (dirty ? askFirst(() => void toggleActive(editing)) : void toggleActive(editing))}
                    disabled={busy}
                    className={`btn-quiet px-4 py-3 ${editing.is_active ? "hover:!text-[color:var(--bad)]" : ""}`}
                  >
                    {editing.is_active ? t("Nonaktifkan", "Deactivate") : t("Aktifkan lagi", "Reactivate")}
                  </button>
                )}
              </div>
              <FormHint
                missing={!draft.name.trim() ? t("Isi nama pelanggan", "Enter customer name") : null}
                className={submitted && !draft.name.trim() ? "!text-[color:var(--bad)] font-medium" : ""}
              />
            </div>
          ) : undefined
        }
      >
        {editing && (
          <div className="space-y-3">
            {liveEditing && liveEditing !== "new" && (
              <dl className="surface-inset grid grid-cols-3 gap-2 rounded-2xl px-3.5 py-2.5 text-center">
                <div>
                  <dt className="ink-faint text-[12px] font-medium">{t("Belanja", "Spent")}</dt>
                  <dd className="mt-0.5 text-sm font-semibold tabular-nums">{formatCompactRupiah(Number(liveEditing.total_spent), lang)}</dd>
                </div>
                <div className="border-x border-[color:var(--hairline)] px-1">
                  <dt className="ink-faint text-[12px] font-medium">{t("Kunjungan", "Visits")}</dt>
                  <dd className="mt-0.5 text-sm font-semibold tabular-nums">{formatQty(liveEditing.visits, lang)}×</dd>
                </div>
                <div>
                  <dt className="ink-faint text-[12px] font-medium">{t("Poin", "Points")}</dt>
                  <dd className="mt-0.5 text-sm font-semibold tabular-nums">{formatQty(liveEditing.points_balance, lang)}</dd>
                </div>
              </dl>
            )}
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama", "Name")}</span>
              <input
                ref={nameRef}
                className="field"
                value={draft.name}
                aria-invalid={submitted && !draft.name.trim() ? true : undefined}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                autoFocus
              />
            </label>
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nomor HP (WhatsApp)", "Phone number (WhatsApp)")}</span>
              <input
                className="field"
                inputMode="tel"
                placeholder="0812 3456 7890"
                value={draft.phone}
                onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
              />
            </label>
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Alamat", "Address")}</span>
              <input
                className="field"
                placeholder={t("cth. Jl. Ahmad Yani No. 5", "e.g. 5 Merdeka Street")}
                value={draft.address}
                onChange={(e) => setDraft({ ...draft, address: e.target.value })}
              />
            </label>
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Tanggal lahir", "Birthday")}</span>
              <DateRangePicker
                single
                variant="field"
                placeholder={t("Belum diisi", "Not set")}
                since={draft.birthday}
                until={draft.birthday}
                max={todayIso()}
                onChange={(day) => setDraft({ ...draft, birthday: day })}
              />
            </label>
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Catatan", "Notes")}</span>
              <input
                className="field"
                placeholder={t("cth. suka kopi susu, gula sedikit", "e.g. prefers less sugar")}
                value={draft.notes}
                onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
              />
            </label>
            {editingId && (
              <div className="hairline-t pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-semibold">
                    {t("Sesuaikan poin", "Adjust points")}
                  </p>
                  <div className="flex items-center gap-1.5" role="group" aria-label={t("Pilihan cepat poin", "Quick point presets")}>
                    {["10", "50", "-10"].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setAdjust((a) => ({ ...a, delta: preset }))}
                        className="chip-btn tabular-nums"
                      >
                        {Number(preset) > 0 ? `+${preset}` : `−${Math.abs(Number(preset))}`}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="mt-2 grid grid-cols-[5.5rem_1fr_auto] gap-2">
                  <input
                    className="field px-2.5 text-center tabular-nums"
                    inputMode="numeric"
                    aria-label={t("Jumlah poin", "Point delta")}
                    placeholder="+10 / -5"
                    value={adjust.delta}
                    onChange={(e) => setAdjust({ ...adjust, delta: e.target.value.replace(/[^0-9-]/g, "") })}
                  />
                  <input
                    className="field"
                    aria-label={t("Alasan penyesuaian", "Adjustment reason")}
                    placeholder={t("Alasan (mis. kompensasi)", "Reason (e.g. compensation)")}
                    value={adjust.notes}
                    onChange={(e) => setAdjust({ ...adjust, notes: e.target.value })}
                  />
                  <button onClick={saveAdjust} disabled={adjustBusy || !Number(adjust.delta)} className="btn-quiet px-3 text-sm">
                    {t("Terapkan", "Apply")}
                  </button>
                </div>
                <SaveError text={adjustError} className="mt-3" />
                <FormHint
                  className="!text-left"
                  missing={!Number(adjust.delta) ? t("Pilih cepat atau isi jumlah poin, mis. +10 atau -5", "Tap a preset or enter points, e.g. +10 or -5") : null}
                />
                {history.data && history.data.length > 0 && (
                  <ul className="surface-inset mt-3 space-y-1.5 rounded-xl px-3 py-2.5 text-[13px]">
                    {history.data.map((m) => (
                      <li key={m.id} className="flex justify-between gap-2">
                        <span className="ink-soft min-w-0 [overflow-wrap:anywhere]">
                          {pointReasonLabel[m.reason]}
                          {m.notes ? ` — ${m.notes}` : ""} · {dayLabel(new Date(m.created_at), tz, dayStart, new Date(), lang)}
                        </span>
                        <span
                          className={`shrink-0 font-semibold tabular-nums ${
                            m.points_delta < 0 ? "text-[color:var(--bad)]" : "text-[color:var(--good)]"
                          }`}
                        >
                          {m.points_delta > 0 ? "+" : "−"}
                          {formatQty(Math.abs(m.points_delta), lang)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </Sheet>
    </div>
  );
}
