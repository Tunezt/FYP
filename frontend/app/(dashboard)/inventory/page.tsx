"use client";

import { changesOnly, useSeen } from "@/lib/changes";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useMinWidth, useOpening, useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { formatQty, formatRupiah, formatUsage } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import { byStockUrgency, PREP_STATION_LABEL, prepStationLabel, runsOutBeforeDelivery, stockLevel, type InventoryItem, type PrepStation } from "@/lib/types";
import { EmptyState, ErrorState, Glass, ItemIcon, ListSkeleton, PaneHead, RowChevron, Sheet, Skeleton } from "@/components/ui";
import { HelpTip } from "@/components/HelpTip";
import { useSaveErrorText } from "@/components/SaveError";
import { FormHint, missingText } from "@/components/FormHint";
import { DecimalInput, DecimalNote } from "@/components/DecimalInput";
import { isDoubtful, isUnclear } from "@/lib/decimal";
import { menuCategoryKey, menuCategoryLabel, menuCategorySuggestionsFor } from "@/lib/pos";
import { sameDraft } from "@/lib/unsaved";
import { IconBox, IconPlus, IconSearch, IconUpload } from "@/components/icons";
import { Figure, PageTitle } from "@/components/motion";

type Draft = {
  name: string;
  unit: string;
  current_stock: string;
  cost_price: string;
  sell_price: string;
  reorder_threshold: string;
  prep_station: PrepStation | null;
  menu_category: string; // till-10: "" = not in a section
};

const EMPTY_DRAFT: Draft = {
  name: "",
  unit: "pcs",
  current_stock: "",
  cost_price: "",
  sell_price: "",
  reorder_threshold: "",
  prep_station: null,
  menu_category: "",
};

const isAtRisk = (item: InventoryItem): boolean => stockLevel(item) !== null;

function riskPill(item: InventoryItem, lang: Lang): { text: string; cls: string } {
  const en = lang === "en";
  if (item.made_to_order) {
    // Ingredients run out, not the item: bad only when not one serving is left.
    if (item.servings_left === 0) return { text: en ? "ingredients out" : "bahan habis", cls: "pill-bad" };
    return { text: en ? "made to order" : "dibuat saat dipesan", cls: "pill-good" };
  }
  const stock = Number(item.current_stock);
  if (stock <= 0) return { text: en ? "out of stock" : "habis", cls: "pill-bad" };
  if (item.days_remaining !== null && item.days_remaining <= 1)
    return {
      text: en
        ? `~${formatQty(item.days_remaining, lang)} ${item.days_remaining === 1 ? "day" : "days"}`
        : `±${formatQty(item.days_remaining, lang)} hari`,
      cls: "pill-bad",
    };
  if (item.days_remaining !== null && item.days_remaining <= 3)
    return {
      text: en ? `~${formatQty(item.days_remaining, lang)} days` : `±${formatQty(item.days_remaining, lang)} hari`,
      cls: "pill-warn",
    };
  if (item.below_reorder_threshold) return { text: en ? "below minimum" : "di bawah minimum", cls: "pill-warn" };
  if (runsOutBeforeDelivery(item)) return { text: en ? "out before delivery" : "habis sebelum kiriman", cls: "pill-warn" };
  return { text: en ? "in stock" : "aman", cls: "pill-good" };
}

function stockMeter(item: InventoryItem): { pct: number; color: string } | null {
  if (item.made_to_order) return null;
  const stock = Number(item.current_stock);
  const threshold = Number(item.reorder_threshold);
  if (stock <= 0) return { pct: 4, color: "var(--bad-fill)" };
  if (isAtRisk(item)) {
    const color = stockLevel(item) === "high" ? "var(--bad-fill)" : "var(--warn-mark)";
    if (item.below_reorder_threshold && threshold > 0) {
      return { pct: Math.max(8, Math.min(100, Math.round((stock / threshold) * 100))), color };
    }
    if (item.days_remaining !== null) {
      return { pct: Math.max(8, Math.min(100, Math.round((item.days_remaining / 7) * 100))), color };
    }
    return { pct: 25, color };
  }
  return null;
}

export default function InventoryPage() {
  const { lang, isEn, t } = useLang();
  const items = useOwnerData<InventoryItem[]>("/api/items");
  const mutate = useOwnerMutation();
  const errorText = useSaveErrorText();
  const [editing, setEditing] = useState<InventoryItem | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [was, setWas] = useState<Draft>(EMPTY_DRAFT); // as the sheet opened
  const seen = useSeen();
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"all" | "menu" | "ingredient" | "risky">("all");

  const { risky, safe } = useMemo(() => {
    const all = items.data ?? [];
    return {
      risky: all
        .filter(isAtRisk)
        .sort(byStockUrgency),
      safe: all.filter((i) => !isAtRisk(i)),
    };
  }, [items.data]);

  const { filteredRisky, filteredSafe } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (i: InventoryItem) => {
      if (scope === "menu" && !(Number(i.sell_price) > 0)) return false;
      if (scope === "ingredient" && Number(i.sell_price) > 0) return false;
      if (scope === "risky" && !isAtRisk(i)) return false;
      if (!q) return true;
      return (
        i.name.toLowerCase().includes(q) ||
        (i.menu_category ?? "").toLowerCase().includes(q) ||
        menuCategoryLabel(i.menu_category ?? "", lang).toLowerCase().includes(q) ||
        i.unit.toLowerCase().includes(q)
      );
    };
    return {
      filteredRisky: risky.filter(matches),
      filteredSafe: safe.filter(matches),
    };
  }, [risky, safe, query, scope, lang]);

  const form = useOpening();
  function openAdd() {
    form.opened();
    setDraft(EMPTY_DRAFT);
    setWas(EMPTY_DRAFT);
    setSubmitted(false);
    setError(null);
    setAdding(true);
  }

  // "Tambah barang" on the overview lands here with the sheet already open.
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has("tambah")) return;
    window.history.replaceState(window.history.state, "", window.location.pathname);
    openAdd();
  }, []);

  function openEdit(item: InventoryItem) {
    form.opened();
    const now: Draft = {
      name: item.name,
      unit: item.unit,
      current_stock: String(Number(item.current_stock)),
      cost_price: String(Number(item.cost_price)),
      sell_price: String(Number(item.sell_price)),
      reorder_threshold: String(Number(item.reorder_threshold)),
      prep_station: item.prep_station ?? null,
      menu_category: menuCategoryLabel(item.menu_category ?? "", lang),
    };
    setDraft(now);
    setWas(now);
    seen.forget();
    setSubmitted(false);
    setError(null);
    setEditing(item);
  }

  async function save() {
    if (itemMissing || unclear || doubtful) {
      setSubmitted(true);
      if (!draft.name.trim()) nameRef.current?.focus();
      return;
    }
    const still = form.press();
    setBusy(true);
    setError(null);
    try {
      const bodyOf = (d: Draft) => ({
        name: d.name.trim(),
        unit: d.unit.trim() || "pcs",
        current_stock: Number(d.current_stock) || 0,
        cost_price: Number(d.cost_price) || 0,
        sell_price: Number(d.sell_price) || 0,
        reorder_threshold: Number(d.reorder_threshold) || 0,
        ...(d.prep_station ? { prep_station: d.prep_station } : {}),
        // "" on an edit takes the product out of its section
        ...(editing || Number(d.sell_price) > 0 ? { menu_category: menuCategoryKey(d.menu_category) } : {}),
      });
      if (editing) {
        // An untouched stock is not sent: it may have moved since this opened.
        await mutate(`/api/items/${editing.id}`, changesOnly(bodyOf(was), bodyOf(draft), seen.over(editing)), "PATCH");
      } else {
        await mutate("/api/items", bodyOf(draft));
      }
      items.reload();
      if (!still()) return;
      setSubmitted(false);
      setAdding(false);
      setEditing(null);
    } catch (e) {
      if (!still()) return;
      seen.learn(e);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const sheetOpen = adding || editing !== null;
  // What the shelves are worth at cost: the number an owner asks for before
  // a big order, and the one a stock-take is checked against.
  const stockValue = (items.data ?? []).reduce(
    (sum, i) => sum + Math.max(0, Number(i.current_stock)) * Number(i.cost_price),
    0
  );
  const sellable = (items.data ?? []).filter((i) => Number(i.sell_price) > 0).length;
  const locale = isEn ? "en-US" : "id-ID";
  // The sections offered: the usual ones first, then any the owner already made.
  const categories = useMemo(() => {
    const suggestions = menuCategorySuggestionsFor(lang);
    const seen = new Map(suggestions.map((c) => [c.toLocaleLowerCase(locale), c]));
    for (const i of items.data ?? []) {
      const c = menuCategoryLabel(i.menu_category ?? "", lang);
      if (c && !seen.has(c.toLocaleLowerCase(locale))) seen.set(c.toLocaleLowerCase(locale), c);
    }
    return [...seen.values()];
  }, [items.data, lang, locale]);
  const negative = [draft.current_stock, draft.cost_price, draft.sell_price, draft.reorder_threshold].some((v) => Number(v) < 0);
  const unclear = [draft.current_stock, draft.cost_price, draft.sell_price, draft.reorder_threshold].some(isUnclear);
  const unit = draft.unit.trim() || "pcs";
  // While adding there is nothing to compare with; `was` holds what an existing item had.
  const doubtful =
    isDoubtful(draft.current_stock, unit, was.current_stock) || isDoubtful(draft.reorder_threshold, unit, was.reorder_threshold);
  /** A number that was there and is gone now: 0 only when it is typed. Its box
   *  shows no example then: a grey 0 looks as if it were typed already. */
  const emptied = (key: "current_stock" | "cost_price" | "sell_price" | "reorder_threshold") =>
    editing !== null && Number(was[key]) !== 0 && !isUnclear(draft[key]) && !/\d/.test(draft[key]);
  const goneNumbers = missingText(
    t("Isi", "Enter"),
    [
      emptied("current_stock") && t("jumlah stok", "current stock"),
      emptied("cost_price") && t("harga modal", "cost price"),
      emptied("sell_price") && t("harga jual", "sell price"),
      emptied("reorder_threshold") && t("batas minimum", "reorder threshold"),
    ],
    lang
  );
  const itemMissing = !draft.name.trim()
    ? t("Isi nama barang", "Enter an item name")
    : goneNumbers
      ? `${goneNumbers}. ${t("Kalau memang nol, ketik 0.", "If it really is zero, type 0.")}`
    : negative
      ? t("Angka stok dan harga tidak boleh negatif", "Stock and price cannot be negative")
      : unclear && submitted
        ? t("Cek lagi angka yang bertanda merah", "Check the number marked in red")
        : doubtful
          ? t("Perjelas dulu angka yang bertanda merah", "Make the number marked in red clear first")
          : null;
  // A price still being typed counts as a price, so nothing below it jumps.
  const sells = Number(draft.sell_price) > 0 || isUnclear(draft.sell_price);

  return (
    <div className="animate-fade-up space-y-[var(--g)]">
      <header className="page-head">
        <div className="min-w-0">
          <PageTitle>{t("Stok", "Inventory")}</PageTitle>
          <p className="sky-note mt-1.5">
            {t(
              "Perkiraan hari tersisa dihitung dari pemakaian 14 hari terakhir",
              "Estimated days remaining based on usage over the last 14 days"
            )}
            <span className="ml-1.5 inline-flex align-middle">
              <HelpTip title={t("Hari tersisa", "Days remaining")}>
                {t(
                  "Sistem menghitung rata-rata pemakaian harian tiap barang selama 14 hari, yang terjual dan yang dipakai resep, lalu memperkirakan kapan stok habis. Kafe yang baru buka dihitung sejak penjualan pertamanya. Barang yang tidak terpakai tidak diberi angka.",
                  "The system averages what each item loses per day over 14 days, sold or used by recipes, to estimate when stock will run out. A cafe that has just opened is counted from its first sale. Items that are not used are left blank."
                )}
              </HelpTip>
            </span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/settings#impor" className="btn-quiet px-3.5 py-2.5 text-sm">
            <IconUpload className="h-4 w-4" /> {t("Impor Excel", "Import Excel")}
          </Link>
          <button onClick={openAdd} className="btn-accent px-4 py-2.5 text-sm">
            <IconPlus className="h-4 w-4" /> {t("Tambah barang", "Add item")}
          </button>
        </div>
      </header>

      {items.loading && !items.data ? (
        <div className="space-y-[var(--g)]" aria-busy="true">
          <div className="glass-card grid divide-y divide-[color:var(--hairline)] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {[0, 1, 2].map((i) => (
              <div key={i} className="space-y-2.5 px-5 py-4 md:px-5 md:py-5">
                <Skeleton className="h-3.5 w-28 rounded-lg" />
                <Skeleton className="h-8 w-36 rounded-xl" />
              </div>
            ))}
          </div>
          <ListSkeleton rows={6} withHeader />
        </div>
      ) : items.error && !items.data ? (
        <Glass>
          <ErrorState onRetry={items.reload} />
        </Glass>
      ) : !items.data || items.data.length === 0 ? (
        <Glass>
          <EmptyState
            icon={<IconBox className="h-5 w-5" />}
            title={t("Stok masih kosong", "No items yet")}
            action={
              <>
                <button type="button" onClick={openAdd} className="btn-accent px-5 py-2.5 text-sm">
                  <IconPlus className="h-4 w-4" />
                  {t("Tambah barang pertama", "Add first item")}
                </button>
                <Link href="/settings#impor" className="btn-quiet px-4 py-2.5 text-sm">
                  {t("Impor Excel di Pengaturan", "Import Excel in Settings")}
                </Link>
              </>
            }
          >
            {t(
              "Tambah barang satu per satu di sini, impor file Excel, atau kirim foto buku stok ke asisten WhatsApp agar terisi otomatis.",
              "Add items manually here, import an Excel sheet, or send a stock-sheet photo to the WhatsApp assistant to import them automatically."
            )}
          </EmptyState>
        </Glass>
      ) : (
        <>
          <Glass className="grid grid-cols-2 overflow-hidden sm:grid-cols-3">
            <div className="border-r border-[color:var(--hairline)] px-4 py-3.5 md:px-5 md:py-5">
              <p className="ink-soft text-[13px] font-medium sm:text-sm">{t("Barang tercatat", "Items tracked")}</p>
              <p className="figure mt-1.5 text-[1.625rem] sm:mt-2 sm:text-[1.875rem]">
                {items.data.length}
                <span className="ink-soft mt-1 block whitespace-normal font-sans text-xs font-medium tracking-normal sm:ml-2 sm:mt-0 sm:inline sm:text-sm">
                  {t(
                    `${sellable} menu · ${items.data.length - sellable} bahan`,
                    `${sellable} menu · ${items.data.length - sellable} ingredients`
                  )}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={() => setScope((s) => (s === "risky" ? "all" : "risky"))}
              aria-pressed={scope === "risky"}
              className={`flex flex-col items-start px-4 py-3.5 text-left transition-colors hover:bg-[color:var(--row-hover)] sm:border-r sm:border-[color:var(--hairline)] md:px-5 md:py-5 ${
                scope === "risky" ? "bg-[color:var(--accent-soft)]" : ""
              }`}
            >
              <p className="ink-soft text-[13px] font-medium sm:text-sm">{t("Perlu perhatian", "Needs attention")}</p>
              <p className="figure mt-1.5 flex flex-wrap items-center gap-2 text-[1.625rem] sm:mt-2 sm:text-[1.875rem]">
                {risky.length}
                {risky.length > 0 ? (
                  <span className={`${risky.some((i) => stockLevel(i) === "high") ? "pill-bad" : "pill-warn"} font-sans tracking-normal`}>
                    {t("segera isi ulang", "restock soon")}
                  </span>
                ) : (
                  <span className="pill-good font-sans tracking-normal">{t("aman semua", "all good")}</span>
                )}
              </p>
            </button>
            <div className="col-span-2 border-t border-[color:var(--hairline)] px-4 py-3.5 sm:col-span-1 sm:border-t-0 md:px-5 md:py-5">
              <p className="ink-soft text-[13px] font-medium sm:text-sm">{t("Nilai stok (harga modal)", "Stock value (at cost)")}</p>
              <p className="figure mt-1.5 text-[1.625rem] sm:mt-2 sm:text-[1.875rem]">
                <Figure value={stockValue} />
              </p>
            </div>
          </Glass>

          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="relative w-full sm:max-w-xs">
              <IconSearch className="ink-faint pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2" />
              <input
                className="control-field cursor-text pl-10"
                type="search"
                aria-label={t("Cari barang", "Search items")}
                placeholder={t("Cari nama barang atau kategori", "Search item or category")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="chip-row flex items-center gap-1.5 overflow-x-auto px-px" role="group" aria-label={t("Filter jenis barang", "Filter item type")}>
              {(
                [
                  { id: "all", label: t("Semua", "All"), count: items.data.length },
                  { id: "menu", label: t("Menu", "Menu"), count: sellable },
                  { id: "ingredient", label: t("Bahan baku", "Ingredients"), count: items.data.length - sellable },
                  { id: "risky", label: t("Perlu perhatian", "Needs attention"), count: risky.length },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setScope(chip.id)}
                  aria-pressed={scope === chip.id}
                  className="choice-chip shrink-0 whitespace-nowrap"
                >
                  {chip.label}
                  <span className="chip-count tabular-nums">{chip.count}</span>
                </button>
              ))}
            </div>
          </div>

          {filteredRisky.length === 0 && filteredSafe.length === 0 ? (
            <Glass>
              <EmptyState
                icon={<IconSearch className="h-5 w-5" />}
                title={t("Tidak ada barang yang cocok", "No matching items")}
                action={
                  <button
                    type="button"
                    onClick={() => {
                      setQuery("");
                      setScope("all");
                    }}
                    className="btn-quiet px-4 py-2 text-sm"
                  >
                    {t("Reset filter", "Reset filters")}
                  </button>
                }
              >
                {t("Coba kata kunci lain atau ubah filter di atas.", "Try a different keyword or switch the filter above.")}
              </EmptyState>
            </Glass>
          ) : (
            <div className="space-y-[var(--g)]">
              {filteredRisky.length > 0 && (
                <section className="group-card min-w-0">
                  <PaneHead className="!justify-start !gap-x-2">
                    <h2 className="section-title">{t("Perlu perhatian", "Needs attention")}</h2>
                    <span className={`${filteredRisky.some((i) => stockLevel(i) === "high") ? "pill-bad" : "pill-warn"} tabular-nums`}>
                      {filteredRisky.length}
                    </span>
                  </PaneHead>
                  <ItemRows items={filteredRisky} onEdit={openEdit} splitMin={2} />
                </section>
              )}
              {filteredSafe.length > 0 && (
                <section className="group-card !mt-[var(--g)] min-w-0">
                  <PaneHead className="!justify-start !gap-x-2">
                    <h2 className="section-title">
                      {filteredRisky.length > 0 ? t("Aman", "In stock") : t("Semua barang", "All items")}
                    </h2>
                    <span className="pill-quiet tabular-nums">{filteredSafe.length}</span>
                  </PaneHead>
                  <ItemRows items={filteredSafe} onEdit={openEdit} splitMin={6} />
                </section>
              )}
            </div>
          )}
        </>
      )}

      <Sheet
        open={sheetOpen}
        dirty={!busy && !sameDraft(draft, was)}
        onClose={() => {
          if (busy) return;
          setSubmitted(false);
          setAdding(false);
          setEditing(null);
        }}
        title={editing ? t(`Ubah ${editing.name}`, `Edit ${editing.name}`) : t("Barang baru", "New item")}
        footer={
          <div>
            {editing && Number(draft.sell_price) > 0 && (
              <p className="ink-faint mb-2.5 text-center text-[13px] leading-snug [text-wrap:balance]">
                {t(
                  "Setelah disimpan, perubahan langsung tampil di kasir dan menu QR.",
                  "Once saved, changes appear on your POS and QR menu right away."
                )}
              </p>
            )}
            {error && (
              <p className="notice notice-bad mb-3" role="alert">
                {error}
              </p>
            )}
            <button
              onClick={save}
              disabled={busy}
              data-incomplete={itemMissing ? "true" : undefined}
              className="btn-accent w-full py-3.5"
            >
              {busy ? t("Menyimpan…", "Saving…") : t("Simpan", "Save")}
            </button>
            <FormHint
              missing={itemMissing}
              className={submitted && itemMissing ? "!text-[color:var(--bad)] font-medium" : ""}
            />
          </div>
        }
      >
        <div className="space-y-3">
          <Field label={t("Nama barang", "Item name")}>
            <input
              ref={nameRef}
              className="field"
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder={t("cth. Biji Arabica", "e.g. Arabica Beans")}
              aria-invalid={submitted && !draft.name.trim() ? true : undefined}
              required
              autoFocus={!editing}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <div className="block">
              <label htmlFor="item-stock" className="ink-soft mb-1.5 block text-[13px] font-medium">
                {t("Jumlah stok", "Current stock")}
              </label>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label={t("Kurangi 1 stok", "Decrease stock by 1")}
                  disabled={isUnclear(draft.current_stock)}
                  onClick={() => {
                    const next = Math.max(0, (Number(draft.current_stock) || 0) - 1);
                    setDraft({ ...draft, current_stock: String(Math.round(next * 1000) / 1000) });
                  }}
                  className="btn-quiet h-[46px] w-11 shrink-0 !rounded-2xl !px-0 text-base font-semibold"
                >
                  −
                </button>
                <DecimalInput
                  id="item-stock"
                  className="field min-w-0 px-2 text-center"
                  note={false}
                  placeholder={emptied("current_stock") ? "" : "0"}
                  unit={unit}
                  was={was.current_stock}
                  aria-invalid={submitted && (Number(draft.current_stock) < 0 || emptied("current_stock")) ? true : undefined}
                  value={draft.current_stock}
                  onValue={(v) => setDraft({ ...draft, current_stock: v })}
                />
                <button
                  type="button"
                  aria-label={t("Tambah 1 stok", "Increase stock by 1")}
                  disabled={isUnclear(draft.current_stock)}
                  onClick={() => {
                    const next = (Number(draft.current_stock) || 0) + 1;
                    setDraft({ ...draft, current_stock: String(Math.round(next * 1000) / 1000) });
                  }}
                  className="btn-quiet h-[46px] w-11 shrink-0 !rounded-2xl !px-0 text-base font-semibold"
                >
                  +
                </button>
              </div>
              <DecimalNote value={draft.current_stock} unit={unit} was={was.current_stock} />
            </div>
            <Field label={t("Satuan", "Unit")}>
              <input
                className="field"
                value={draft.unit}
                onChange={(e) => setDraft({ ...draft, unit: e.target.value })}
                placeholder="kg / pcs / liter"
                required
              />
            </Field>
            <Field label={t("Harga modal (Rp)", "Cost price (Rp)")}>
              <DecimalInput
                kind="price"
                className="field"
                told={submitted}
                placeholder={emptied("cost_price") ? "" : "0"}
                aria-invalid={submitted && emptied("cost_price") ? true : undefined}
                value={draft.cost_price}
                onValue={(v) => setDraft({ ...draft, cost_price: v })}
              />
            </Field>
            <Field label={t("Harga jual (Rp)", "Sell price (Rp)")}>
              <DecimalInput
                kind="price"
                className="field"
                told={submitted}
                placeholder={emptied("sell_price") ? "" : t("0 = bahan baku", "0 = ingredient")}
                aria-invalid={submitted && emptied("sell_price") ? true : undefined}
                value={draft.sell_price}
                onValue={(v) => setDraft({ ...draft, sell_price: v })}
              />
            </Field>
          </div>
          <Margin cost={Number(draft.cost_price)} sell={Number(draft.sell_price)} unit={unit} />
          <Field label={t("Batas minimum (dapat peringatan kalau di bawah ini)", "Reorder threshold (alert when below this)")}>
            <DecimalInput
              className="field"
              placeholder={emptied("reorder_threshold") ? "" : "0"}
              unit={unit}
              was={was.reorder_threshold}
              aria-invalid={submitted && (Number(draft.reorder_threshold) < 0 || emptied("reorder_threshold")) ? true : undefined}
              value={draft.reorder_threshold}
              onValue={(v) => setDraft({ ...draft, reorder_threshold: v })}
            />
          </Field>
          {sells && (
            <div>
              <p className="mb-1.5 text-[13px] font-medium">
                {t("Disiapkan di", "Prepared at")}{" "}
                <span className="ink-faint font-normal">
                  {t("— menentukan slip bar atau slip dapur", "— routes to bar or kitchen slip")}
                </span>
              </p>
              <div className="segmented grid w-full grid-cols-3 gap-[3px]" role="group" aria-label={t("Disiapkan di", "Prepared at")}>
                {(Object.keys(PREP_STATION_LABEL) as PrepStation[]).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setDraft({ ...draft, prep_station: st })}
                    aria-pressed={draft.prep_station === st}
                    className="segmented-item whitespace-nowrap px-2 text-[13px]"
                  >
                    {prepStationLabel(st, lang)}
                  </button>
                ))}
              </div>
              {!draft.prep_station && (
                <p className="mt-1.5 text-xs" style={{ color: "var(--warn)" }}>
                  {t(
                    'Belum diatur — sampai dipilih, item ini dicetak di slip bar dengan tanda "tujuan belum diatur".',
                    'Not set yet — until chosen, this item prints on the bar slip marked "station not set".'
                  )}
                </p>
              )}
            </div>
          )}
          {sells && (
            <div>
              <label className="mb-1.5 block text-[13px] font-medium" htmlFor="menu-category">
                {t("Kategori menu", "Menu category")}{" "}
                <span className="ink-faint font-normal">
                  {t("— judul bagian di kasir dan menu QR", "— section heading on POS and QR menu")}
                </span>
              </label>
              <div className="mb-2 flex flex-wrap gap-2" role="group" aria-label={t("Pilih kategori", "Choose category")}>
                {categories.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setDraft({ ...draft, menu_category: draft.menu_category === c ? "" : c })}
                    aria-pressed={draft.menu_category.trim().toLocaleLowerCase(locale) === c.toLocaleLowerCase(locale)}
                    className="choice-chip"
                  >
                    {c}
                  </button>
                ))}
              </div>
              <input
                id="menu-category"
                className="field"
                maxLength={40}
                value={draft.menu_category}
                onChange={(e) => setDraft({ ...draft, menu_category: e.target.value })}
                placeholder={t("atau tulis sendiri, mis. Teh", "or type your own, e.g. Tea")}
              />
              {!draft.menu_category.trim() && (
                <p className="ink-faint mt-1.5 text-xs">
                  {t('Tanpa kategori, produk ini tampil di bagian "Lainnya".', 'Without a category, this item appears under "Other".')}
                </p>
              )}
            </div>
          )}
        </div>
      </Sheet>
    </div>
  );
}

/** Lays a list out as two balanced columns of one pane on wide screens so a
 * row is never a name on the far left and a number a metre away. */
function ItemRows({
  items,
  onEdit,
  splitMin = 0,
  stretch = false,
}: {
  items: InventoryItem[];
  onEdit: (i: InventoryItem) => void;
  splitMin?: number;
  stretch?: boolean;
}) {
  const { lang, t } = useLang();
  const wide = useMinWidth(1280);
  if (splitMin > 0 && wide && items.length >= splitMin) {
    const half = Math.ceil(items.length / 2);
    const singleRow = items.length === 2;
    return (
      <div className="split-rows grid grid-cols-2">
        <ItemRows items={items.slice(0, half)} onEdit={onEdit} stretch={singleRow} />
        <ItemRows items={items.slice(half)} onEdit={onEdit} stretch={singleRow} />
      </div>
    );
  }
  return (
    <ul className={`group-body ${stretch ? "flex h-full flex-col" : ""}`}>
      {items.map((item) => {
        const pill = riskPill(item, lang);
        const meter = stockMeter(item);
        return (
          <li key={item.id} className={stretch ? "flex flex-1" : undefined}>
            <button
              onClick={() => onEdit(item)}
              className={`list-row list-row-action ${stretch ? "h-full min-w-0 flex-1" : ""}`}
              style={{ ["--row-inset" as string]: "4.25rem" }}
            >
              <ItemIcon name={item.name} />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium leading-snug [overflow-wrap:anywhere]">{item.name}</p>
                <p className="ink-faint text-xs tabular-nums">
                  {Number(item.sell_price) > 0 ? (
                    <>
                      <span className="ink-soft font-medium">{formatRupiah(item.sell_price, lang)}</span>
                      {item.menu_category ? ` · ${menuCategoryLabel(item.menu_category, lang)}` : ""}
                      <span className="hidden sm:inline">
                        {` · ${item.prep_station ? prepStationLabel(item.prep_station, lang) : t("tujuan belum diatur", "station not set")}`}
                      </span>
                    </>
                  ) : Number(item.cost_price) > 0 ? (
                    <>
                      <span className="ink-soft font-medium">
                        {formatRupiah(item.cost_price, lang)}/{item.unit}
                      </span>
                      {` · ${t("bahan baku", "ingredient")}`}
                    </>
                  ) : (
                    t("bahan baku", "ingredient")
                  )}
                </p>
                {/* Its own line, never truncated: on a phone this is the part the
                    owner came to read (which ingredient limits the item, the usage). */}
                {(item.made_to_order && item.limiting_ingredient) || (!item.made_to_order && item.avg_daily_usage) ? (
                  <p className="ink-faint text-xs tabular-nums">
                    {item.made_to_order
                      ? t(`terbatas bahan: ${item.limiting_ingredient}`, `limited by: ${item.limiting_ingredient}`)
                      : `~${formatUsage(Number(item.avg_daily_usage), lang)} ${item.unit}/${t("hari", "day")}`}
                  </p>
                ) : null}
              </div>
              <div className="shrink-0 text-right">
                {item.made_to_order ? (
                  <p className="mb-0.5 text-sm font-semibold tabular-nums">
                    {item.servings_left === null || item.servings_left === undefined ? "–" : `${lang === "en" ? "~" : "±"}${formatQty(item.servings_left, lang)}`}{" "}
                    <span className="ink-faint text-xs font-normal">{t("porsi", "servings")}</span>
                  </p>
                ) : (
                  <p className="mb-0.5 text-sm font-semibold tabular-nums">
                    {formatQty(item.current_stock, lang)}{" "}
                    <span className="ink-faint text-xs font-normal">{item.unit}</span>
                  </p>
                )}
                <span className={pill.cls}>{pill.text}</span>
                {meter && (
                  <span
                    className="ml-auto mt-1 block h-1 w-16 overflow-hidden rounded-full bg-[color:var(--fill)]"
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
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** What one unit earns at these prices, said the moment both are typed —
 * and said plainly when the price is under what it costs. */
function Margin({ cost, sell, unit }: { cost: number; sell: number; unit: string }) {
  const { t } = useLang();
  if (!(cost > 0) || !(sell > 0)) return null;
  const gain = sell - cost;
  if (gain < 0)
    return (
      <p className="notice notice-warn !py-2.5 text-[13px]" role="status">
        {t(
          `Harga jual di bawah modal: rugi ${formatRupiah(-gain)} tiap ${unit}.`,
          `Sell price is below cost: losing ${formatRupiah(-gain)} per ${unit}.`
        )}
      </p>
    );
  const pct = Math.round((gain / sell) * 100);
  return (
    <p className="ink-soft -mt-0.5 flex flex-wrap items-center gap-1.5 text-[13px]" role="status">
      {t("Untung", "Profit")}{" "}
      <span className="font-semibold text-[color:var(--ink)] tabular-nums">{formatRupiah(gain)}</span>{" "}
      {t(`tiap ${unit}`, `per ${unit}`)}
      <span className="pill-good tabular-nums">{pct}%</span>
    </p>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="ink-soft mb-1.5 block text-[13px] font-medium">{label}</span>
      {children}
    </label>
  );
}
