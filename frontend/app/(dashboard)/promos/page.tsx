"use client";

import { changesOnly, useSeen } from "@/lib/changes";
import { Fragment, useMemo, useRef, useState } from "react";
import { DateRangePicker } from "@/components/DateRangePicker";
import { Select } from "@/components/Select";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { cafeDay, fromCafeTime, useCafeClock } from "@/lib/cafe-clock";
import { copyText } from "@/lib/copy";
import { fullDateLabel } from "@/lib/dates";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import type { InventoryItem, PromoCondition, PromoRow, VoucherRow } from "@/lib/types";
import { EmptyState, ErrorState, Glass, MoneyInput, PaneHead, Plate, Sheet, Skeleton, TIME_RE, TimeField } from "@/components/ui";
import { HelpTip } from "@/components/HelpTip";
import { PageTitle } from "@/components/motion";
import { FormHint } from "@/components/FormHint";
import { DecimalInput } from "@/components/DecimalInput";
import { showDecimal } from "@/lib/decimal";
import { sameDraft } from "@/lib/unsaved";
import { SaveError, usePressSave, useSaveErrorText } from "@/components/SaveError";
import { IconCheck, IconCopy, IconPlus, IconSearch, IconSpark, IconTicket } from "@/components/icons";

function formatShortDate(iso: string, lang: Lang): string {
  return fullDateLabel(new Date(iso), undefined, lang);
}

/** The last day it still counts: an end at midnight belongs to the day before. */
const lastMoment = (end: string) => new Date(Date.parse(end) - 1);
const lastDay = (end: string, lang: Lang) => formatShortDate(lastMoment(end).toISOString(), lang);
const dayAfter = (day: string) => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);

const DAYS_ID = ["Sen", "Sel", "Rab", "Kam", "Jum", "Sab", "Min"];
const DAYS_EN = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const KIND_LABEL: Record<PromoRow["kind"], string> = {
  percent_off: "Diskon persen",
  amount_off: "Potongan rupiah",
  bonus_item: "Bonus barang",
};
const KIND_LABEL_EN: Record<PromoRow["kind"], string> = {
  percent_off: "Percent discount",
  amount_off: "Fixed amount off",
  bonus_item: "Bonus item",
};

type Draft = {
  name: string;
  kind: PromoRow["kind"];
  value: string;            // percent as "10" or rupiah as "5000"
  item_id: string;          // "" = whole bill
  bonus_item_id: string;    // "" = same item
  bonus_quantity: string;
  max_per_order: string;
  buy_quantity: string;     // multiples condition
  days: number[];           // day_of_week condition ([] = every day)
  time_start: string;       // time_window ("" = all day)
  time_end: string;
  starts_at: string;        // date_range ("" = open)
  ends_at: string;          // the last day it counts; stored as the midnight after it
  min_spend: string;
};
const EMPTY: Draft = {
  name: "", kind: "percent_off", value: "", item_id: "", bonus_item_id: "", bonus_quantity: "1", max_per_order: "",
  buy_quantity: "1", days: [], time_start: "", time_end: "", starts_at: "", ends_at: "", min_spend: "",
};

function describeConditions(conds: PromoCondition[], lang: Lang): string[] {
  const en = lang === "en";
  const days = en ? DAYS_EN : DAYS_ID;
  const out: string[] = [];
  for (const c of conds) {
    if (c.kind === "day_of_week" && c.days_of_week) out.push(c.days_of_week.map((d) => days[d]).join(", "));
    if (c.kind === "time_window") out.push(`${(c.time_start ?? "").slice(0, 5)}–${(c.time_end ?? "").slice(0, 5)}`);
    if (c.kind === "date_range")
      out.push(
        `${c.starts_at ? formatShortDate(c.starts_at, lang) : "…"} ${en ? "to" : "s/d"} ${c.ends_at ? lastDay(c.ends_at, lang) : "…"}`
      );
    if (c.kind === "min_spend" && c.amount)
      out.push(`${en ? "min. spend" : "min. belanja"} ${formatRupiah(c.amount, lang)}`);
    if (c.kind === "multiples" && c.quantity)
      out.push(`${en ? "every" : "tiap"} ${Number(c.quantity)} pcs`);
  }
  return out.length ? out : [en ? "always active" : "selalu berlaku"];
}

/** As many as are loaded: older ones are found by their code. */
const VOUCHERS_MAX = 200;

type VoucherDraft = {
  mode: "single" | "batch";
  code: string;
  count: string;
  prefix: string;
  batch_name: string;
  kind: VoucherRow["kind"];
  value: string;
  max_discount: string;
  min_spend: string;
  expires_at: string;
  max_uses: string;
};
const EMPTY_VOUCHER: VoucherDraft = {
  mode: "single", code: "", count: "10", prefix: "", batch_name: "", kind: "amount_off", value: "", max_discount: "",
  min_spend: "", expires_at: "", max_uses: "1",
};

/** 0.025 as the page writes it: "2,5" in Indonesian, "2.5" in English. */
const percentText = (rate: string | number, lang: Lang) =>
  showDecimal(String(Math.round(Number(rate) * 10000) / 100), "quantity", lang);

export default function PromosPage() {
  const { lang, isEn, t } = useLang();
  useCafeClock();
  const days = isEn ? DAYS_EN : DAYS_ID;
  const kindLabel = isEn ? KIND_LABEL_EN : KIND_LABEL;
  const errorText = useSaveErrorText();
  const sw = usePressSave();
  const promos = useOwnerData<PromoRow[]>("/api/promos?include_inactive=true");
  const [promoFilter, setPromoFilter] = useState<"all" | "active" | "inactive">("all");
  const [stay, setStay] = useState<string[]>([]); // switched under this filter, so still shown in it
  const seats = useRef<string[]>([]);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [voucherQuery, setVoucherQuery] = useState("");
  const vouchers = useOwnerData<VoucherRow[]>(`/api/vouchers?q=${encodeURIComponent(voucherQuery)}&include_inactive=true&limit=${VOUCHERS_MAX}`);
  const [voucherSheet, setVoucherSheet] = useState(false);
  const [vdraft, setVdraft] = useState<VoucherDraft>(EMPTY_VOUCHER);
  const [vsubmitted, setVsubmitted] = useState(false);
  const [vbusy, setVbusy] = useState(false);
  const [verror, setVerror] = useState<string | null>(null);
  const [made, setMade] = useState<VoucherRow[] | null>(null);

  const vNum = Number(vdraft.value);
  const voucherMissing = !(vNum > 0)
    ? vdraft.kind === "percent_off"
      ? t("Isi persen potongan (1–100)", "Enter discount percent (1–100)")
      : t("Isi potongan rupiah", "Enter discount amount")
    : vdraft.kind === "percent_off" && vNum > 100
      ? t("Persen potongan paling banyak 100", "Discount percent cannot exceed 100")
      : vdraft.mode === "single" && vdraft.code.trim().length < 3
        ? t("Isi kode, minimal 3 karakter", "Enter a code of at least 3 characters")
        : vdraft.mode === "batch" && !(Number(vdraft.count) >= 1 && Number(vdraft.count) <= 1000)
          ? t("Jumlah kode antara 1 dan 1000", "Code count must be between 1 and 1000")
          : vdraft.expires_at && vdraft.expires_at < cafeDay()
            ? t("Tanggal berlaku sudah lewat", "The expiry date has already passed")
            : !(Number(vdraft.max_uses) >= 1 && Number(vdraft.max_uses) <= 1_000_000)
              ? t("Isi pemakaian per kode, minimal 1", "Enter uses per code, at least 1")
              : null;

  async function saveVoucher() {
    if (voucherMissing) {
      setVsubmitted(true);
      return;
    }
    setVbusy(true);
    setVerror(null);
    try {
      const rows = await mutate<VoucherRow[]>("/api/vouchers", {
        kind: vdraft.kind,
        value: vdraft.kind === "percent_off" ? (Number(vdraft.value) / 100).toFixed(4) : Number(vdraft.value).toFixed(2),
        code: vdraft.mode === "single" ? vdraft.code.trim() : null,
        count: vdraft.mode === "batch" ? Number(vdraft.count) : 1,
        prefix: vdraft.mode === "batch" ? vdraft.prefix.trim() : "",
        batch_name: vdraft.mode === "batch" ? vdraft.batch_name.trim() || null : null,
        max_discount: vdraft.kind === "percent_off" && Number(vdraft.max_discount) > 0 ? Number(vdraft.max_discount).toFixed(2) : null,
        min_spend: Number(vdraft.min_spend || 0).toFixed(2),
        // "until the 30th" includes the 30th
        expires_at: vdraft.expires_at ? fromCafeTime(`${vdraft.expires_at}T23:59`).toISOString() : null,
        max_uses: Number(vdraft.max_uses),
      });
      setMade(Array.isArray(rows) ? rows : null);
      setVsubmitted(false);
      setVoucherSheet(false);
      setVdraft(EMPTY_VOUCHER);
      vouchers.reload();
    } catch (e: unknown) {
      setVerror(errorText(e));
    } finally {
      setVbusy(false);
    }
  }

  const toggleVoucher = (v: VoucherRow) =>
    sw.press(v.id, async () => {
      await mutate(`/api/vouchers/${v.id}`, { is_active: !v.is_active }, "PATCH");
      vouchers.reload();
    });

  const items = useOwnerData<InventoryItem[]>("/api/items");
  const mutate = useOwnerMutation();
  const [editing, setEditing] = useState<PromoRow | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [was, setWas] = useState<Draft>(EMPTY); // as the sheet opened
  const seen = useSeen();
  const [psubmitted, setPsubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const itemName = (id: string | null) => (items.data ?? []).find((i) => i.id === id)?.name ?? "—";

  const pNum = Number(draft.value);
  const promoMissing = !draft.name.trim()
    ? t("Isi nama promo", "Enter a promo name")
    : draft.kind !== "bonus_item" && !(pNum > 0)
      ? draft.kind === "percent_off"
        ? t("Isi persen diskon (1–100)", "Enter discount percent (1–100)")
        : t("Isi potongan rupiah", "Enter discount amount")
      : draft.kind === "percent_off" && pNum > 100
        ? t("Persen diskon paling banyak 100", "Discount percent cannot exceed 100")
        : draft.kind === "bonus_item" && !draft.item_id
          ? t("Pilih barang yang dibeli", "Select the item purchased")
          : draft.item_id && !(Number(draft.buy_quantity) >= 1)
            ? t("Isi jumlah yang dibeli, minimal 1", "Enter how many to buy, at least 1")
            : draft.kind === "bonus_item" && !(Number(draft.bonus_quantity) >= 1)
              ? t("Isi jumlah yang gratis, minimal 1", "Enter how many are free, at least 1")
              : draft.max_per_order !== "" && !(Number(draft.max_per_order) >= 1)
                ? t("Maksimal per struk minimal 1, atau kosongkan", "Max per bill must be at least 1, or leave it blank")
                : (draft.time_start || draft.time_end) && !(TIME_RE.test(draft.time_start) && TIME_RE.test(draft.time_end))
                  ? t("Isi jam mulai dan jam selesai lengkap, mis. 14:00", "Enter a full start and end time, e.g. 14:00")
                  : draft.time_start && draft.time_start === draft.time_end
                    ? t("Jam mulai dan jam selesai tidak boleh sama", "Start and end time cannot be the same")
                    : draft.starts_at && draft.ends_at && draft.ends_at < draft.starts_at
                      ? t("Tanggal akhir tidak boleh sebelum tanggal mulai", "End date cannot be before the start date")
                      : null;

  function open(p: PromoRow | "new") {
    setEditing(p);
    setPsubmitted(false);
    setError(null);
    seen.forget();
    if (p === "new") {
      setDraft(EMPTY);
      setWas(EMPTY);
      return;
    }
    const cond = (k: PromoCondition["kind"]) => p.conditions.find((c) => c.kind === k);
    const now: Draft = {
      name: p.name,
      kind: p.kind,
      value: p.kind === "percent_off" ? String(Math.round(Number(p.value) * 10000) / 100) : String(Math.round(Number(p.value))),
      item_id: p.item_id ?? "",
      bonus_item_id: p.bonus_item_id ?? "",
      bonus_quantity: String(Number(p.bonus_quantity)),
      max_per_order: p.max_per_order ? String(p.max_per_order) : "",
      buy_quantity: cond("multiples")?.quantity ? String(Number(cond("multiples")!.quantity)) : "1",
      days: cond("day_of_week")?.days_of_week ?? [],
      time_start: (cond("time_window")?.time_start ?? "").slice(0, 5),
      time_end: (cond("time_window")?.time_end ?? "").slice(0, 5),
      starts_at: cond("date_range")?.starts_at ? cafeDay(new Date(cond("date_range")!.starts_at!)) : "",
      ends_at: cond("date_range")?.ends_at ? cafeDay(lastMoment(cond("date_range")!.ends_at!)) : "",
      min_spend: cond("min_spend")?.amount ? String(Math.round(Number(cond("min_spend")!.amount))) : "",
    };
    setDraft(now);
    setWas(now);
  }

  function conditionsOf(draft: Draft) {
    const conds: Record<string, unknown>[] = [];
    if (draft.days.length > 0 && draft.days.length < 7) conds.push({ kind: "day_of_week", days_of_week: [...draft.days].sort() });
    if (draft.time_start && draft.time_end) conds.push({ kind: "time_window", time_start: draft.time_start, time_end: draft.time_end });
    if (draft.starts_at || draft.ends_at) {
      // A day that was not changed keeps the exact moment it had.
      const had = editing !== "new" ? editing?.conditions.find((c) => c.kind === "date_range") : undefined;
      const moment = (day: string, before: string, stored: string | null | undefined, midnight: string) =>
        !day ? null : stored && day === before ? stored : fromCafeTime(`${midnight}T00:00`).toISOString();
      conds.push({
        kind: "date_range",
        starts_at: moment(draft.starts_at, was.starts_at, had?.starts_at, draft.starts_at),
        ends_at: moment(draft.ends_at, was.ends_at, had?.ends_at, draft.ends_at && dayAfter(draft.ends_at)),
      });
    }
    if (Number(draft.min_spend) > 0) conds.push({ kind: "min_spend", amount: Number(draft.min_spend) });
    if (draft.item_id && Number(draft.buy_quantity) > 1) conds.push({ kind: "multiples", quantity: Number(draft.buy_quantity) });
    return conds;
  }

  async function save() {
    if (promoMissing) {
      setPsubmitted(true);
      return;
    }
    setBusy(true);
    setError(null);
    const valueOf = (d: Draft) => (d.kind === "percent_off" ? (Number(d.value) / 100).toFixed(4) : d.kind === "amount_off" ? Number(d.value).toFixed(2) : "0");
    try {
      if (editing === "new") {
        await mutate("/api/promos", {
          name: draft.name.trim(),
          kind: draft.kind,
          value: valueOf(draft),
          item_id: draft.item_id || null,
          bonus_item_id: draft.kind === "bonus_item" && draft.bonus_item_id ? draft.bonus_item_id : null,
          bonus_quantity: draft.kind === "bonus_item" ? Number(draft.bonus_quantity || 1) : 1,
          max_per_order: draft.max_per_order ? Number(draft.max_per_order) : null,
          conditions: conditionsOf(draft),
        });
      } else if (editing) {
        const bodyOf = (d: Draft) => ({
          name: d.name.trim(),
          value: valueOf(d),
          ...(d.kind === "bonus_item" ? { bonus_quantity: Number(d.bonus_quantity || 1) } : {}),
          max_per_order: d.max_per_order ? Number(d.max_per_order) : null,
          conditions: conditionsOf(d),
        });
        await mutate(`/api/promos/${editing.id}`, changesOnly(bodyOf(was), bodyOf(draft), seen.over(editing)), "PATCH");
      }
      setEditing(null);
      promos.reload();
    } catch (e: unknown) {
      seen.learn(e);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (p: PromoRow) =>
    sw.press(p.id, async () => {
      await mutate(`/api/promos/${p.id}`, { is_active: !p.is_active }, "PATCH");
      setStay((s) => [...s, p.id]);
      promos.reload();
    });

  async function copyCode(code: string) {
    if (!(await copyText(code))) return;
    setCopiedCode(code);
    window.setTimeout(() => setCopiedCode((c) => (c === code ? null : c)), 1500);
  }

  // The server lists the live promos first. A card that was just switched keeps
  // its place all the same, so the one beside it never lands under the finger.
  const allPromos = useMemo(() => {
    const rows = promos.data ?? [];
    if (rows.length === 0) return rows;
    const seat = new Map(seats.current.map((id, i) => [id, i]));
    if (rows.length !== seat.size || rows.some((p) => !seat.has(p.id))) {
      seats.current = rows.map((p) => p.id);
      return rows;
    }
    return [...rows].sort((a, b) => seat.get(a.id)! - seat.get(b.id)!);
  }, [promos.data]);
  const activePromos = allPromos.filter((p) => p.is_active);
  const inactivePromos = allPromos.filter((p) => !p.is_active);
  const visiblePromos =
    promoFilter === "all" ? allPromos : allPromos.filter((p) => p.is_active === (promoFilter === "active") || stay.includes(p.id));
  const totalPromoCost = allPromos.reduce((s, p) => s + Number(p.given_away), 0);
  const allVouchers = vouchers.data ?? [];
  const now = new Date();
  const spentVouchers = allVouchers.filter((v) => v.uses >= v.max_uses).length;
  const usableVouchers = allVouchers.filter(
    (v) => v.is_active && v.uses < v.max_uses && (!v.expires_at || new Date(v.expires_at) > now)
  ).length;

  return (
    <div className="animate-fade-up space-y-[var(--g)]">
      <header className="page-head">
        <div>
          <div className="flex items-center gap-1.5">
            <PageTitle>{t("Promo", "Promos")}</PageTitle>
            <HelpTip title={t("Promo", "Promos")}>
              {t(
                'Promo menyala sendiri saat semua syaratnya terpenuhi di kasir — hari, jam, tanggal, minimal belanja — dan berhenti sendiri begitu tidak. Biayanya masuk pembukuan sebagai "Diskon promo", terpisah dari diskon kasir.',
                'Promos turn on automatically at the till when all conditions match — day, hours, dates, minimum spend — and turn off when they do not. Their cost posts to the ledger as "Promo discount", separate from manual cashier discounts.'
              )}
            </HelpTip>
          </div>
          {allPromos.length > 0 && (
            <p className="sky-note mt-[7px] tabular-nums">
              {activePromos.length} {t("aktif", "active")}
              {inactivePromos.length > 0 ? ` · ${inactivePromos.length} ${t("nonaktif", "inactive")}` : ""}
              {" · "}
              {t("total biaya", "total cost")}{" "}
              <span className="font-medium text-[color:var(--ink)]">{formatRupiah(totalPromoCost, lang)}</span>
            </p>
          )}
        </div>
        <button onClick={() => open("new")} className="btn-accent px-4 py-2.5 text-sm">
          <IconPlus className="h-4 w-4" /> {t("Promo baru", "New promo")}
        </button>
      </header>

      {promos.loading && !promos.data ? (
        <ul className="grid gap-[var(--g)] md:grid-cols-2 min-[1500px]:grid-cols-3" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <li key={i} className="glass-card space-y-3 px-4 py-4 md:px-5">
              <Skeleton className="h-4 w-36 rounded-lg" />
              <Skeleton className="h-3.5 w-48 rounded-lg" />
              <div className="hairline-t grid grid-cols-2 gap-3 pt-3">
                <Skeleton className="h-7 w-16 rounded-lg" />
                <Skeleton className="h-7 w-20 rounded-lg" />
              </div>
            </li>
          ))}
        </ul>
      ) : promos.error && !promos.data ? (
        <Glass>
          <ErrorState onRetry={promos.reload} />
        </Glass>
      ) : allPromos.length === 0 ? (
        <Plate>
          <EmptyState
            icon={<IconSpark className="h-5 w-5" />}
            title={t("Belum ada promo", "No promos yet")}
            action={
              <button type="button" onClick={() => open("new")} className="btn-accent px-5 py-2.5 text-sm">
                <IconPlus className="h-4 w-4" />
                {t("Buat promo pertama", "Create first promo")}
              </button>
            }
          >
            {t(
              "Buat beli 1 gratis 1, diskon jam sepi, atau potongan untuk belanja di atas nominal tertentu. Promo menyala otomatis di kasir.",
              "Create buy-1-get-1 deals, off-peak discounts, or savings above a minimum spend. Promos apply automatically at the till."
            )}
          </EmptyState>
        </Plate>
      ) : (
        <>
          <div>
          <div className="chip-row -my-1.5 flex items-center gap-1.5 overflow-x-auto px-px" role="group" aria-label={t("Filter status promo", "Filter promo status")}>
            {(
              [
                { id: "all", label: t("Semua", "All"), count: allPromos.length },
                { id: "active", label: t("Aktif", "Active"), count: activePromos.length },
                { id: "inactive", label: t("Nonaktif", "Inactive"), count: inactivePromos.length },
              ] as const
            ).map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={() => {
                  setPromoFilter(chip.id);
                  setStay([]);
                }}
                aria-pressed={promoFilter === chip.id}
                className="choice-chip shrink-0 whitespace-nowrap"
              >
                {chip.label}
                <span className="chip-count tabular-nums">{chip.count}</span>
              </button>
            ))}
          </div>
          </div>
          {visiblePromos.length === 0 ? (
            <Plate>
              <EmptyState icon={<IconSpark className="h-5 w-5" />} title={t("Tidak ada promo di kategori ini", "No promos in this filter")} />
            </Plate>
          ) : (
            <ul className="grid gap-[var(--g)] md:grid-cols-2 min-[1500px]:grid-cols-3">
              {visiblePromos.map((p) => (
                <li key={p.id} className="min-w-0">
                  <Glass className={`flex h-full flex-col px-4 py-4 transition-opacity md:px-5 ${p.is_active ? "" : "opacity-[.88]"}`}>
                    <div className="flex min-w-0 items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className={`flex min-w-0 flex-wrap items-center gap-2 text-[15px] font-semibold leading-snug ${p.is_active ? "" : "ink-soft"}`}>
                          <span className="line-clamp-2 [overflow-wrap:anywhere]">{p.name}</span>
                          {p.is_active ? (
                            <span className="pill-good shrink-0 gap-1">
                              <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
                              {t("aktif", "active")}
                            </span>
                          ) : (
                            <span className="pill-quiet shrink-0">{t("mati", "off")}</span>
                          )}
                        </p>
                      </div>
                      <div className="flex shrink-0 gap-1.5">
                        <button onClick={() => open(p)} className="chip-btn">{t("Ubah", "Edit")}</button>
                        <button
                          onClick={() => toggle(p)}
                          disabled={sw.busy === p.id}
                          className={`chip-btn ${p.is_active ? "hover:!text-[color:var(--bad)]" : ""}`}
                        >
                          {p.is_active ? t("Matikan", "Turn off") : t("Nyalakan", "Turn on")}
                        </button>
                      </div>
                    </div>
                    <SaveError text={sw.errorOf(p.id)} className="mb-1.5 mt-3" />
                    <p className="ink-soft mt-1.5 text-[13px] leading-snug">
                      {kindLabel[p.kind]}
                      {p.kind === "percent_off" ? ` · ${percentText(p.value, lang)}%` : ""}
                      {p.kind === "amount_off" ? ` · ${formatRupiah(p.value, lang)}` : ""}
                      {p.item_id ? ` · ${itemName(p.item_id)}` : p.kind !== "bonus_item" ? t(" · seluruh struk", " · whole bill") : ""}
                      {p.kind === "bonus_item"
                        ? t(
                            ` → gratis ${Number(p.bonus_quantity)} ${p.bonus_item_id ? itemName(p.bonus_item_id) : "barang yang sama"}`,
                            ` → free ${Number(p.bonus_quantity)} ${p.bonus_item_id ? itemName(p.bonus_item_id) : "same item"}`
                          )
                        : ""}
                      {p.max_per_order ? t(` · maks ${p.max_per_order}×/struk`, ` · max ${p.max_per_order}×/bill`) : ""}
                    </p>
                    <p className="ink-faint mb-3 mt-1 text-[13px]">{describeConditions(p.conditions, lang).join(" · ")}</p>
                    <dl className="hairline-t mt-auto grid grid-cols-2 gap-2 pt-3 text-xs">
                      <div>
                        <dt className="ink-faint">{t("Dipakai", "Used")}</dt>
                        <dd className="mt-0.5 text-sm font-semibold tabular-nums">{formatQty(p.applications, lang)}×</dd>
                      </div>
                      <div>
                        <dt className="ink-faint">{t("Biaya promo", "Promo cost")}</dt>
                        <dd className="mt-0.5 text-sm font-semibold tabular-nums">{formatRupiah(p.given_away, lang)}</dd>
                      </div>
                    </dl>
                  </Glass>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {/* Vouchers (M8-T4) */}
      <section className="group-card" hidden={promos.loading && !promos.data}>{/* nothing below a list whose length is not known yet */}
        <PaneHead>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="flex items-center gap-2 section-title">
              {t("Voucher", "Vouchers")}
              <HelpTip title={t("Voucher", "Vouchers")}>
                {t(
                  "Kode yang diketik kasir saat bayar. Satu kode bisa sekali pakai atau berkali-kali, punya masa berlaku dan minimal belanja. Dua kasir yang memakai kode sekali-pakai bersamaan: hanya satu yang berhasil.",
                  "Codes cashiers type at checkout. A code can be single-use or multi-use, with an expiry date and minimum spend. If two cashiers enter a single-use code at the same time, only one succeeds."
                )}
              </HelpTip>
            </h2>
            {allVouchers.length > 0 && (
              <span className="pill-quiet tabular-nums">
                {allVouchers.length >= VOUCHERS_MAX
                  ? t(`${VOUCHERS_MAX} terbaru`, `latest ${VOUCHERS_MAX}`)
                  : `${usableVouchers} ${t("aktif", "active")}${spentVouchers > 0 ? ` · ${spentVouchers} ${t("habis", "used")}` : ""}`}
              </span>
            )}
          </div>
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="relative min-w-0 flex-1 sm:w-48 sm:flex-none">
              <IconSearch className="ink-faint pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2" />
              <input
                className="control-field cursor-text pl-9"
                type="search"
                aria-label={t("Cari kode voucher", "Search voucher code")}
                placeholder={t("Cari kode", "Search code")}
                value={voucherQuery}
                onChange={(e) => setVoucherQuery(e.target.value)}
              />
            </div>
            <button
              onClick={() => {
                setVerror(null);
                setVsubmitted(false);
                setVoucherSheet(true);
              }}
              className="btn-quiet h-10 shrink-0 px-3.5 py-0 text-sm"
            >
              <IconPlus className="h-4 w-4" /> {t("Buat voucher", "Create voucher")}
            </button>
          </div>
        </PaneHead>
        {made && made.length > 0 && (
          <div className="px-[var(--hair-x)] pb-3 pt-1">
            <div className="flex items-start justify-between gap-3">
              <p className="flex items-center gap-1.5 text-sm font-semibold text-[color:var(--good)]">
                <IconCheck className="h-4 w-4" />
                {isEn
                  ? `${made.length} ${made.length === 1 ? "code" : "codes"} created${made[0].batch_name ? ` — ${made[0].batch_name}` : ""}`
                  : `${made.length} kode dibuat${made[0].batch_name ? ` — ${made[0].batch_name}` : ""}`}
              </p>
              <button onClick={() => setMade(null)} className="chip-btn">{t("tutup", "close")}</button>
            </div>
            <p className="surface-inset mt-3 break-words rounded-xl px-3 py-2 text-[13px] font-semibold leading-relaxed tracking-[0.04em]">{made.map((m) => m.code).join("  ")}</p>
          </div>
        )}
        {vouchers.loading && !vouchers.data ? (
          <div aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className={`list-row px-5 ${i > 0 ? "hairline-t" : ""}`}>
                <Skeleton className="h-4 w-24 rounded-lg" />
                <Skeleton className="h-3.5 w-32 rounded-lg" />
                <Skeleton className="ml-auto h-6 w-16 rounded-full" />
              </div>
            ))}
          </div>
        ) : vouchers.error && !vouchers.data ? (
          <ErrorState onRetry={vouchers.reload} />
        ) : !vouchers.data || vouchers.data.length === 0 ? (
            <EmptyState
              icon={<IconTicket className="h-5 w-5" />}
              title={
                voucherQuery
                  ? t("Kode voucher tidak ditemukan", "No matching voucher code")
                  : t("Belum ada voucher", "No vouchers yet")
              }
              action={
                voucherQuery ? (
                  <button type="button" onClick={() => setVoucherQuery("")} className="btn-quiet px-4 py-2 text-sm">
                    {t("Hapus pencarian", "Clear search")}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setVerror(null);
                      setVoucherSheet(true);
                    }}
                    className="btn-quiet px-4 py-2 text-sm"
                  >
                    <IconPlus className="h-4 w-4" />
                    {t("Buat voucher", "Create voucher")}
                  </button>
                )
              }
            >
              {voucherQuery
                ? t("Coba cari potongan kode lain atau hapus pencarian.", "Try a different code or clear your search.")
                : t(
                    "Buat satu kode promo, atau cetak sekaligus banyak kode untuk dibagikan ke pelanggan.",
                    "Create a single code or generate a batch of codes to hand out to customers."
                  )}
            </EmptyState>
        ) : (
          <>
          <ul className="group-body md:hidden">
            {vouchers.data.map((v) => {
              const spent = v.uses >= v.max_uses;
              const expired = v.expires_at ? new Date(v.expires_at) <= now : false;
              const dead = !v.is_active || spent || expired;
              const copied = copiedCode === v.code;
              return (
                <li key={v.id} className="list-row flex-wrap items-start">
                  <div className={`min-w-0 flex-1 ${dead ? "ink-faint" : ""}`}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`whitespace-nowrap text-[14px] font-semibold tracking-[0.04em] ${spent ? "line-through" : ""}`}>
                        {v.code}
                      </span>
                      {!dead && (
                        <button
                          type="button"
                          onClick={() => copyCode(v.code)}
                          aria-label={t(`Salin kode ${v.code}`, `Copy code ${v.code}`)}
                          className="icon-btn -my-2 h-11 w-11 xl:my-0 xl:h-8 xl:w-8 xl:relative xl:after:absolute xl:after:-inset-1.5 xl:after:content-['']"
                        >
                          {copied ? <IconCheck className="h-4 w-4 text-[color:var(--good)]" /> : <IconCopy className="h-4 w-4" />}
                        </button>
                      )}
                      {spent && <span className="pill-quiet">{t("habis", "used")}</span>}
                      {!spent && expired && <span className="pill-quiet">{t("kedaluwarsa", "expired")}</span>}
                      {!spent && !expired && !v.is_active && <span className="pill-quiet">{t("mati", "off")}</span>}
                    </div>
                    <p className="mt-0.5 text-[13px] tabular-nums">
                      {v.kind === "percent_off" ? `${percentText(v.value, lang)}%` : formatRupiah(v.value, lang)}
                      {v.max_discount ? ` (${t("maks", "max")} ${formatRupiah(v.max_discount, lang)})` : ""}
                      {Number(v.min_spend) > 0 ? ` · min ${formatRupiah(v.min_spend, lang)}` : ""}
                    </p>
                    <p className="ink-faint mt-0.5 text-xs tabular-nums">
                      {formatQty(v.uses, lang)} / {formatQty(v.max_uses, lang)} {t("dipakai", "used")}
                      {v.expires_at ? ` · ${t("s/d", "until")} ${lastDay(v.expires_at, lang)}` : ""}
                      {v.batch_name ? ` · ${v.batch_name}` : ""}
                    </p>
                    {v.max_uses > 1 && (
                      <span className="mt-1.5 block h-1 w-24 overflow-hidden rounded-full bg-[color:var(--fill)]" aria-hidden>
                        <span
                          className="block h-full rounded-full"
                          style={{
                            width: `${Math.min(100, Math.round((v.uses / v.max_uses) * 100))}%`,
                            background: spent ? "var(--ink-faint)" : "var(--accent-fill)",
                          }}
                        />
                      </span>
                    )}
                  </div>
                  <button
                    onClick={() => toggleVoucher(v)}
                    disabled={sw.busy === v.id}
                    className={`chip-btn mt-0.5 shrink-0 ${v.is_active ? "hover:!text-[color:var(--bad)]" : ""}`}
                  >
                    {v.is_active ? t("Matikan", "Turn off") : t("Nyalakan", "Turn on")}
                  </button>
                  <SaveError text={sw.errorOf(v.id)} row />
                </li>
              );
            })}
          </ul>
          <div className="hidden overflow-x-auto px-5 pb-2 md:block">
            <table className="w-full min-w-[660px] text-sm">
              <thead className="table-head text-left">
                <tr>
                  <th className="pb-2 pr-4 pt-2 font-medium">{t("Kode", "Code")}</th>
                  <th className="px-4 pb-2 pt-2 font-medium">{t("Potongan", "Discount")}</th>
                  <th className="px-4 pb-2 pt-2 text-right font-medium">{t("Dipakai", "Used")}</th>
                  <th className="px-4 pb-2 pt-2 font-medium">{t("Berlaku sampai", "Expires")}</th>
                  <th className="px-4 pb-2 pt-2 font-medium">{t("Batch", "Batch")}</th>
                  <th className="pb-2 pl-4 pt-2" />
                </tr>
              </thead>
              <tbody>
                {vouchers.data.map((v) => {
                  const spent = v.uses >= v.max_uses;
                  const expired = v.expires_at ? new Date(v.expires_at) <= now : false;
                  const dead = !v.is_active || spent || expired;
                  const copied = copiedCode === v.code;
                  return (
                    <Fragment key={v.id}>
                    <tr className={`hairline-t transition-colors hover:bg-[color:var(--row-hover)] ${dead ? "ink-faint" : ""}`}>
                      <td className="whitespace-nowrap py-3 pr-4">
                        <div className="flex items-center gap-2">
                          <span className={`text-[14px] font-semibold tracking-[0.04em] ${spent ? "line-through" : ""}`}>{v.code}</span>
                          {!dead && (
                            <button
                              type="button"
                              onClick={() => copyCode(v.code)}
                              title={copied ? t("Tersalin", "Copied") : t("Salin kode", "Copy code")}
                              aria-label={t(`Salin kode ${v.code}`, `Copy code ${v.code}`)}
                              className="icon-btn -my-1.5 h-11 w-11 xl:my-0 xl:h-8 xl:w-8 xl:relative xl:after:absolute xl:after:-inset-1.5 xl:after:content-['']"
                            >
                              {copied ? <IconCheck className="h-4 w-4 text-[color:var(--good)]" /> : <IconCopy className="h-4 w-4" />}
                            </button>
                          )}
                          {spent && <span className="pill-quiet">{t("habis", "used")}</span>}
                          {!spent && expired && <span className="pill-quiet">{t("kedaluwarsa", "expired")}</span>}
                          {!spent && !expired && !v.is_active && <span className="pill-quiet">{t("mati", "off")}</span>}
                        </div>
                      </td>
                      <td className="px-4 py-3 tabular-nums">
                        {v.kind === "percent_off" ? `${percentText(v.value, lang)}%` : formatRupiah(v.value, lang)}
                        {v.max_discount ? ` (${t("maks", "max")} ${formatRupiah(v.max_discount, lang)})` : ""}
                        {Number(v.min_spend) > 0 ? ` · min ${formatRupiah(v.min_spend, lang)}` : ""}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right tabular-nums">
                        <span>{formatQty(v.uses, lang)} / {formatQty(v.max_uses, lang)}</span>
                        {v.max_uses > 1 && (
                          <span className="ml-auto mt-1 block h-1 w-14 overflow-hidden rounded-full bg-[color:var(--fill)]" aria-hidden>
                            <span
                              className="block h-full rounded-full"
                              style={{
                                width: `${Math.min(100, Math.round((v.uses / v.max_uses) * 100))}%`,
                                background: spent ? "var(--ink-faint)" : "var(--accent-fill)",
                              }}
                            />
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 tabular-nums">
                        {v.expires_at ? lastDay(v.expires_at, lang) : "—"}
                      </td>
                      <td className="px-4 py-3">{v.batch_name ?? "—"}</td>
                      <td className="py-3 pl-4 text-right">
                        <button
                          onClick={() => toggleVoucher(v)}
                          disabled={sw.busy === v.id}
                          className={`chip-btn ${dead ? "opacity-80" : ""} ${v.is_active ? "hover:!text-[color:var(--bad)]" : ""}`}
                        >
                          {v.is_active ? t("Matikan", "Turn off") : t("Nyalakan", "Turn on")}
                        </button>
                      </td>
                    </tr>
                    {sw.errorOf(v.id) && (
                      <tr>
                        <td colSpan={6} className="pb-3">
                          <SaveError text={sw.errorOf(v.id)} row />
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {allVouchers.length >= VOUCHERS_MAX && (
            <p className="ink-soft px-5 pb-4 pt-2 text-[13px]">
              {t(
                `Yang tampil ${VOUCHERS_MAX} voucher terbaru. Yang lain bisa dicari lewat kodenya.`,
                `Showing the latest ${VOUCHERS_MAX} vouchers. Find older ones by their code.`
              )}
            </p>
          )}
          </>
        )}
      </section>

      <Sheet
        open={voucherSheet}
        title={t("Buat voucher", "Create voucher")}
        dirty={!vbusy && !sameDraft(vdraft, EMPTY_VOUCHER)}
        onClose={() => {
          if (vbusy) return;
          setVoucherSheet(false);
          setVdraft(EMPTY_VOUCHER);
        }}
        footer={
          voucherSheet ? (
            <div>
              {verror && (
                <p className="notice notice-bad mb-3" role="alert">
                  {verror}
                </p>
              )}
              <button
                onClick={saveVoucher}
                disabled={vbusy}
                data-incomplete={voucherMissing ? "true" : undefined}
                className="btn-accent w-full py-3.5"
              >
                {vbusy
                  ? t("Membuat…", "Creating…")
                  : vdraft.mode === "batch"
                    ? t(`Buat ${vdraft.count || 1} kode`, `Create ${vdraft.count || 1} ${Number(vdraft.count || 1) === 1 ? "code" : "codes"}`)
                    : t("Buat kode", "Create code")}
              </button>
              <FormHint
                missing={voucherMissing}
                className={vsubmitted && voucherMissing ? "!text-[color:var(--bad)] font-medium" : ""}
              />
            </div>
          ) : undefined
        }
      >
        {voucherSheet && (
          <div className="space-y-3">
            <div className="segmented flex w-full" role="group" aria-label={t("Jumlah kode", "Code count")}>
              {(["single", "batch"] as const).map((m) => (
                <button key={m} type="button" onClick={() => setVdraft({ ...vdraft, mode: m })}
                  aria-pressed={vdraft.mode === m}
                  className="segmented-item flex-1">
                  {m === "single" ? t("Satu kode", "Single code") : t("Banyak kode (batch)", "Multiple codes (batch)")}
                </button>
              ))}
            </div>
            {vdraft.mode === "single" ? (
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Kode", "Code")}</span>
                <input
                  className="field tracking-[0.04em]"
                  placeholder={t("HEMAT5", "SAVE5")}
                  aria-invalid={vsubmitted && vdraft.code.trim().length < 3 ? true : undefined}
                  required
                  maxLength={32}
                  value={vdraft.code}
                  onChange={(e) => setVdraft({ ...vdraft, code: e.target.value.toUpperCase() })}
                  autoFocus
                />
              </label>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jumlah kode", "Code count")}</span>
                  <input className="field" inputMode="numeric" maxLength={4} value={vdraft.count} onChange={(e) => setVdraft({ ...vdraft, count: e.target.value.replace(/[^0-9]/g, "") })} />
                </label>
                <label className="block">
                  <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Awalan", "Prefix")}</span>
                  <input className="field tracking-[0.04em]" placeholder={t("PRNM", "CAFE")} maxLength={8} value={vdraft.prefix} onChange={(e) => setVdraft({ ...vdraft, prefix: e.target.value.toUpperCase() })} />
                </label>
                <label className="col-span-2 block">
                  <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama batch", "Batch name")}</span>
                  <input className="field" placeholder={t("Flyer September", "September Flyer")} maxLength={120} value={vdraft.batch_name} onChange={(e) => setVdraft({ ...vdraft, batch_name: e.target.value })} />
                </label>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <label className="block max-[380px]:col-span-2">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jenis", "Type")}</span>
                <Select
                  variant="field"
                  allowEmpty={false}
                  ariaLabel={t("Jenis voucher", "Voucher type")}
                  options={[
                    { value: "amount_off", label: t("Potongan rupiah", "Fixed amount off") },
                    { value: "percent_off", label: t("Diskon persen", "Percent discount") },
                  ]}
                  value={vdraft.kind}
                  onChange={(value) => setVdraft({ ...vdraft, kind: value as VoucherRow["kind"] })}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {vdraft.kind === "percent_off" ? t("Diskon (%)", "Discount (%)") : t("Potongan (Rp)", "Amount off (Rp)")}
                </span>
                {vdraft.kind === "percent_off" ? (
                  <DecimalInput
                    className="field"
                    places={2}
                    placeholder="15"
                    aria-invalid={vsubmitted && (!(vNum > 0) || vNum > 100) ? true : undefined}
                    value={vdraft.value}
                    onValue={(v) => setVdraft({ ...vdraft, value: v })}
                  />
                ) : (
                  <MoneyInput
                    className="field"
                    placeholder={isEn ? "5,000" : "5.000"}
                    aria-invalid={vsubmitted && !(vNum > 0) ? true : undefined}
                    value={vdraft.value}
                    onValue={(v) => setVdraft({ ...vdraft, value: v })}
                  />
                )}
              </label>
              {vdraft.kind === "percent_off" && (
                <label className="block">
                  <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Maksimal potongan (Rp)", "Max discount (Rp)")}</span>
                  <MoneyInput className="field" placeholder={isEn ? "15,000" : "15.000"} value={vdraft.max_discount} onValue={(v) => setVdraft({ ...vdraft, max_discount: v })} />
                </label>
              )}
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Minimal belanja (Rp)", "Minimum spend (Rp)")}</span>
                <MoneyInput className="field" placeholder="0" value={vdraft.min_spend} onValue={(v) => setVdraft({ ...vdraft, min_spend: v })} />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Berlaku sampai", "Expires on")}</span>
                <DateRangePicker
                  single
                  variant="field"
                  placeholder={t("Tanpa batas", "No expiry")}
                  since={vdraft.expires_at}
                  until={vdraft.expires_at}
                  onChange={(day) => setVdraft({ ...vdraft, expires_at: day })}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Pemakaian per kode", "Uses per code")}</span>
                <input className="field" inputMode="numeric" maxLength={7} value={vdraft.max_uses} onChange={(e) => setVdraft({ ...vdraft, max_uses: e.target.value.replace(/[^0-9]/g, "") })} />
              </label>
            </div>
          </div>
        )}
      </Sheet>

      <Sheet
        open={editing !== null}
        title={editing === "new" ? t("Promo baru", "New promo") : t("Ubah promo", "Edit promo")}
        dirty={!busy && !sameDraft(draft, was)}
        onClose={() => !busy && setEditing(null)}
        footer={
          editing ? (
            <div>
              {error && (
                <p className="notice notice-bad mb-3" role="alert">
                  {error}
                </p>
              )}
              <button
                onClick={save}
                disabled={busy}
                data-incomplete={promoMissing ? "true" : undefined}
                className="btn-accent w-full py-3.5"
              >
                {busy ? t("Menyimpan…", "Saving…") : t("Simpan", "Save")}
              </button>
              <FormHint
                missing={promoMissing}
                className={psubmitted && promoMissing ? "!text-[color:var(--bad)] font-medium" : ""}
              />
            </div>
          ) : undefined
        }
      >
        {editing && (
          <div className="space-y-3">
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama", "Name")}</span>
              <input
                className="field"
                placeholder={t("cth. Happy Hour Sore", "e.g. Afternoon Happy Hour")}
                aria-invalid={psubmitted && !draft.name.trim() ? true : undefined}
                maxLength={120}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                autoFocus
              />
            </label>
            {editing === "new" && (
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jenis", "Type")}</span>
                <Select
                  variant="field"
                  allowEmpty={false}
                  ariaLabel={t("Jenis promo", "Promo type")}
                  options={[
                    { value: "percent_off", label: t("Diskon persen", "Percent discount") },
                    { value: "amount_off", label: t("Potongan rupiah", "Fixed amount off") },
                    { value: "bonus_item", label: t("Bonus barang (beli N gratis M)", "Bonus item (buy N get M free)") },
                  ]}
                  value={draft.kind}
                  onChange={(value) => setDraft({ ...draft, kind: value as Draft["kind"] })}
                />
              </label>
            )}
            {draft.kind !== "bonus_item" && (
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {draft.kind === "percent_off" ? t("Diskon (%)", "Discount (%)") : t("Potongan (Rp)", "Amount off (Rp)")}
                </span>
                {draft.kind === "percent_off" ? (
                  <DecimalInput
                    className="field"
                    places={2}
                    placeholder="15"
                    aria-invalid={psubmitted && (!(pNum > 0) || pNum > 100) ? true : undefined}
                    value={draft.value}
                    onValue={(v) => setDraft({ ...draft, value: v })}
                  />
                ) : (
                  <MoneyInput
                    className="field"
                    placeholder={isEn ? "10,000" : "10.000"}
                    aria-invalid={psubmitted && !(pNum > 0) ? true : undefined}
                    value={draft.value}
                    onValue={(v) => setDraft({ ...draft, value: v })}
                  />
                )}
              </label>
            )}
            {editing === "new" && (
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {draft.kind === "bonus_item" ? t("Barang yang dibeli", "Item purchased") : t("Berlaku untuk", "Applies to")}
                </span>
                <Select
                  variant="field"
                  className={psubmitted && draft.kind === "bonus_item" && !draft.item_id ? "!border-[color:var(--bad)]" : ""}
                  placeholder={draft.kind === "bonus_item" ? t("— pilih barang —", "— select item —") : t("Seluruh struk", "Whole bill")}
                  ariaLabel={draft.kind === "bonus_item" ? t("Barang yang dibeli", "Item purchased") : t("Berlaku untuk", "Applies to")}
                  options={(items.data ?? []).map((i) => ({ value: i.id, label: i.name }))}
                  value={draft.item_id}
                  onChange={(value) => setDraft({ ...draft, item_id: value })}
                />
              </label>
            )}
            {draft.kind === "bonus_item" && (
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Beli (pcs)", "Buy (pcs)")}</span>
                  <input className="field" inputMode="numeric" value={draft.buy_quantity} onChange={(e) => setDraft({ ...draft, buy_quantity: e.target.value.replace(/[^0-9]/g, "") })} />
                </label>
                <label className="block">
                  <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Gratis (pcs)", "Free (pcs)")}</span>
                  <input className="field" inputMode="numeric" value={draft.bonus_quantity} onChange={(e) => setDraft({ ...draft, bonus_quantity: e.target.value.replace(/[^0-9]/g, "") })} />
                </label>
                {editing === "new" && (
                  <label className="col-span-2 block">
                    <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Barang gratis", "Free item")}</span>
                    <Select
                      variant="field"
                      placeholder={t("Barang yang sama", "Same item")}
                      ariaLabel={t("Barang gratis", "Free item")}
                      options={(items.data ?? []).map((i) => ({ value: i.id, label: i.name }))}
                      value={draft.bonus_item_id}
                      onChange={(value) => setDraft({ ...draft, bonus_item_id: value })}
                    />
                  </label>
                )}
              </div>
            )}
            {draft.kind !== "bonus_item" && draft.item_id && (
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Tiap berapa pcs (kelipatan)", "Every N pcs (multiples)")}</span>
                <input className="field" inputMode="numeric" value={draft.buy_quantity} onChange={(e) => setDraft({ ...draft, buy_quantity: e.target.value.replace(/[^0-9]/g, "") })} />
              </label>
            )}
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                {t("Maksimal per struk (kosong = tanpa batas)", "Max per bill (blank = unlimited)")}
              </span>
              <input className="field" placeholder={t("cth. 2", "e.g. 2")} inputMode="numeric" maxLength={4} value={draft.max_per_order} onChange={(e) => setDraft({ ...draft, max_per_order: e.target.value.replace(/[^0-9]/g, "") })} />
            </label>

            <div className="hairline-t !mt-5 pt-4">
              <p className="text-[15px] font-semibold">{t("Syarat", "Conditions")}</p>
              <p className="ink-faint text-xs">{t("Kosongkan kalau promo berlaku setiap saat.", "Leave blank if the promo applies at all times.")}</p>
            </div>
            <div>
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Hari", "Days")}</span>
              <div className="grid grid-cols-7 gap-1.5 sm:flex">
                {days.map((d, i) => {
                  const on = draft.days.includes(i);
                  return (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setDraft({ ...draft, days: on ? draft.days.filter((x) => x !== i) : [...draft.days, i] })}
                      aria-pressed={on}
                      className="choice-chip justify-center max-sm:!px-0 sm:min-w-[3rem]"
                    >
                      {d}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="grid grid-cols-2 items-end gap-2">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jam mulai", "Start time")}</span>
                <TimeField value={draft.time_start} onChange={(v) => setDraft({ ...draft, time_start: v })} />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jam selesai", "End time")}</span>
                <TimeField value={draft.time_end} onChange={(v) => setDraft({ ...draft, time_end: v })} />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Mulai tanggal", "Start date")}</span>
                <DateRangePicker
                  single
                  variant="field"
                  placeholder={t("Mulai hari ini", "Starting today")}
                  since={draft.starts_at}
                  until={draft.starts_at}
                  onChange={(day) => setDraft({ ...draft, starts_at: day })}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Sampai tanggal (termasuk)", "End date (included)")}</span>
                <DateRangePicker
                  single
                  variant="field"
                  placeholder={t("Tanpa batas", "No end date")}
                  since={draft.ends_at}
                  until={draft.ends_at}
                  onChange={(day) => setDraft({ ...draft, ends_at: day })}
                />
              </label>
            </div>
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Minimal belanja (Rp)", "Minimum spend (Rp)")}</span>
              <MoneyInput className="field" placeholder="0" value={draft.min_spend} onValue={(v) => setDraft({ ...draft, min_spend: v })} />
            </label>
          </div>
        )}
      </Sheet>
    </div>
  );
}
