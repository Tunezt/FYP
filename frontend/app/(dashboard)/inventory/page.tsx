"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useMinWidth, useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import { PREP_STATION_LABEL, prepStationLabel, runsOutBeforeDelivery, type InventoryItem, type PrepStation } from "@/lib/types";
import { EmptyState, ErrorState, Glass, ItemIcon, ListSkeleton, MoneyInput, RowChevron, Sheet, Skeleton } from "@/components/ui";
import { HelpTip } from "@/components/HelpTip";
import { FormHint } from "@/components/FormHint";
import { menuCategorySuggestionsFor } from "@/lib/pos";
import { IconBox, IconPlus } from "@/components/icons";
import { Figure } from "@/components/motion";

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

function isAtRisk(item: InventoryItem): boolean {
  if (item.made_to_order) return item.servings_left === 0;
  return (
    item.below_reorder_threshold ||
    (item.days_remaining !== null && item.days_remaining <= 3) ||
    runsOutBeforeDelivery(item)
  );
}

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
      text: en ? `~${item.days_remaining} ${item.days_remaining === 1 ? "day" : "days"}` : `±${item.days_remaining} hari`,
      cls: "pill-bad",
    };
  if (item.days_remaining !== null && item.days_remaining <= 3)
    return { text: en ? `~${item.days_remaining} days` : `±${item.days_remaining} hari`, cls: "pill-warn" };
  if (item.below_reorder_threshold) return { text: en ? "below minimum" : "di bawah minimum", cls: "pill-warn" };
  if (runsOutBeforeDelivery(item)) return { text: en ? "out before delivery" : "habis sebelum kiriman", cls: "pill-warn" };
  return { text: en ? "in stock" : "aman", cls: "pill-good" };
}

export default function InventoryPage() {
  const { lang, isEn, t } = useLang();
  const items = useOwnerData<InventoryItem[]>("/api/items");
  const mutate = useOwnerMutation();
  const [editing, setEditing] = useState<InventoryItem | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { risky, safe } = useMemo(() => {
    const all = items.data ?? [];
    return {
      risky: all
        .filter(isAtRisk)
        .sort((a, b) => (a.days_remaining ?? 99) - (b.days_remaining ?? 99)),
      safe: all.filter((i) => !isAtRisk(i)),
    };
  }, [items.data]);

  function openAdd() {
    setDraft(EMPTY_DRAFT);
    setError(null);
    setAdding(true);
  }

  function openEdit(item: InventoryItem) {
    setDraft({
      name: item.name,
      unit: item.unit,
      current_stock: String(Number(item.current_stock)),
      cost_price: String(Number(item.cost_price)),
      sell_price: String(Number(item.sell_price)),
      reorder_threshold: String(Number(item.reorder_threshold)),
      prep_station: item.prep_station ?? null,
      menu_category: item.menu_category ?? "",
    });
    setError(null);
    setEditing(item);
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const body = {
        name: draft.name.trim(),
        unit: draft.unit.trim() || "pcs",
        current_stock: Number(draft.current_stock) || 0,
        cost_price: Number(draft.cost_price) || 0,
        sell_price: Number(draft.sell_price) || 0,
        reorder_threshold: Number(draft.reorder_threshold) || 0,
        ...(draft.prep_station ? { prep_station: draft.prep_station } : {}),
        // "" on an edit takes the product out of its section
        ...(Number(draft.sell_price) > 0 || editing ? { menu_category: draft.menu_category.trim() } : {}),
      };
      if (editing) {
        await mutate(`/api/items/${editing.id}`, body, "PATCH");
      } else {
        await mutate("/api/items", body);
      }
      setAdding(false);
      setEditing(null);
      items.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Gagal menyimpan — coba lagi ya.", "Could not save — please try again."));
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
      const c = i.menu_category?.trim();
      if (c && !seen.has(c.toLocaleLowerCase(locale))) seen.set(c.toLocaleLowerCase(locale), c);
    }
    return [...seen.values()];
  }, [items.data, lang, locale]);
  const negative = [draft.current_stock, draft.cost_price, draft.sell_price, draft.reorder_threshold].some((v) => Number(v) < 0);
  const itemMissing = !draft.name.trim()
    ? t("Isi nama barang", "Enter an item name")
    : negative
      ? t("Angka stok dan harga tidak boleh negatif", "Stock and price cannot be negative")
      : null;

  return (
    <div className="animate-fade-up space-y-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="page-title">{t("Stok", "Inventory")}</h1>
          <p className="ink-soft mt-1 flex items-center gap-2 text-sm">
            {t(
              "Perkiraan hari tersisa dihitung dari penjualan 14 hari terakhir",
              "Estimated days remaining based on the last 14 days of sales"
            )}
            <HelpTip title={t("Hari tersisa", "Days remaining")}>
              {t(
                "Sistem menghitung rata-rata penjualan harian tiap barang selama 14 hari, lalu memperkirakan kapan stok habis. Barang yang jarang terjual tidak diberi angka.",
                "The system averages each item's daily sales over 14 days to estimate when stock will run out. Rarely sold items are left blank."
              )}
            </HelpTip>
          </p>
        </div>
        <button onClick={openAdd} className="btn-accent px-4 py-2.5 text-sm">
          <IconPlus className="h-4 w-4" /> {t("Tambah barang", "Add item")}
        </button>
      </header>

      {items.loading && !items.data ? (
        <div className="space-y-6" aria-busy="true">
          <div className="glass-card grid divide-y divide-[color:var(--hairline)] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {[0, 1, 2].map((i) => (
              <div key={i} className="space-y-2.5 px-5 py-4 md:px-6 md:py-5">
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
                <Link href="/settings" className="btn-quiet px-4 py-2.5 text-sm">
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
          <Glass className="grid divide-y divide-[color:var(--hairline)] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            <div className="px-5 py-4 md:px-6 md:py-5">
              <p className="ink-soft text-sm font-medium">{t("Barang tercatat", "Items tracked")}</p>
              <p className="figure mt-2 text-[1.875rem]">
                {items.data.length}
                <span className="ink-soft ml-2 font-sans text-sm font-medium tracking-normal">
                  {t(
                    `${sellable} dijual · ${items.data.length - sellable} bahan baku`,
                    `${sellable} for sale · ${items.data.length - sellable} ingredients`
                  )}
                </span>
              </p>
            </div>
            <div className="px-5 py-4 md:px-6 md:py-5">
              <p className="ink-soft text-sm font-medium">{t("Perlu perhatian", "Needs attention")}</p>
              <p className="figure mt-2 flex items-center gap-2.5 text-[1.875rem]">
                {risky.length}
                {risky.length > 0 ? (
                  <span className="pill-warn font-sans tracking-normal">{t("segera isi ulang", "restock soon")}</span>
                ) : (
                  <span className="pill-good font-sans tracking-normal">{t("aman semua", "all good")}</span>
                )}
              </p>
            </div>
            <div className="px-5 py-4 md:px-6 md:py-5">
              <p className="ink-soft text-sm font-medium">{t("Nilai stok (harga modal)", "Stock value (at cost)")}</p>
              <p className="figure mt-2 text-[1.875rem]">
                <Figure value={stockValue} />
              </p>
            </div>
          </Glass>

          <div
            className={
              risky.length > 0
                ? "grid items-start gap-x-6 gap-y-8 min-[1440px]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]"
                : ""
            }
          >
            {risky.length > 0 && (
              <section className="min-w-0">
                <div className="mb-3 flex items-baseline gap-2">
                  <h2 className="section-title">{t("Perlu perhatian", "Needs attention")}</h2>
                  <span className="pill-warn tabular-nums">{risky.length}</span>
                </div>
                <ItemRows items={risky} onEdit={openEdit} />
              </section>
            )}
            <section className="min-w-0">
              <h2 className="mb-3 section-title">
                {risky.length > 0 ? t("Aman", "In stock") : t("Semua barang", "All items")}
              </h2>
              {safe.length === 0 ? (
                <p className="ink-faint group-card px-5 py-4 text-sm">
                  {t("Semua barang sedang butuh perhatian.", "Every item currently needs attention.")}
                </p>
              ) : (
                <ItemRows items={safe} onEdit={openEdit} split={risky.length === 0} />
              )}
            </section>
          </div>
        </>
      )}

      <Sheet
        open={sheetOpen}
        onClose={() => {
          setAdding(false);
          setEditing(null);
        }}
        title={editing ? t(`Ubah ${editing.name}`, `Edit ${editing.name}`) : t("Barang baru", "New item")}
      >
        <div className="space-y-3">
          <Field label={t("Nama barang", "Item name")}>
            <input
              className="field"
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder={t("cth. Biji Arabica", "e.g. Arabica Beans")} aria-required="true"
              autoFocus={!editing}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t("Jumlah stok", "Current stock")}>
              <input
                className="field tabular-nums"
                type="number"
                min="0"
                step="any"
                placeholder="0"
                value={draft.current_stock}
                onChange={(e) => setDraft({ ...draft, current_stock: e.target.value })}
              />
            </Field>
            <Field label={t("Satuan", "Unit")}>
              <input
                className="field"
                value={draft.unit}
                onChange={(e) => setDraft({ ...draft, unit: e.target.value })}
                placeholder="kg / pcs / liter" aria-required="true"
              />
            </Field>
            <Field label={t("Harga modal (Rp)", "Cost price (Rp)")}>
              <PriceInput
                placeholder="0"
                value={draft.cost_price}
                onValue={(v) => setDraft({ ...draft, cost_price: v })}
              />
            </Field>
            <Field label={t("Harga jual (Rp)", "Sell price (Rp)")}>
              <PriceInput
                placeholder={t("0 = bahan baku", "0 = ingredient")}
                value={draft.sell_price}
                onValue={(v) => setDraft({ ...draft, sell_price: v })}
              />
            </Field>
          </div>
          <Margin cost={Number(draft.cost_price)} sell={Number(draft.sell_price)} unit={draft.unit.trim() || "pcs"} />
          <Field label={t("Batas minimum (dapat peringatan kalau di bawah ini)", "Reorder threshold (alert when below this)")}>
            <input
              className="field tabular-nums"
              type="number"
              min="0"
              step="any"
              placeholder="0"
              value={draft.reorder_threshold}
              onChange={(e) => setDraft({ ...draft, reorder_threshold: e.target.value })}
            />
          </Field>
          {Number(draft.sell_price) > 0 && (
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
                    className="segmented-item min-h-[2.5rem] whitespace-nowrap px-2 text-[13px]"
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
          {Number(draft.sell_price) > 0 && (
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
                    className="choice-chip min-h-[2.5rem]"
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
          {error && (
            <p className="notice notice-bad">
              {error}
            </p>
          )}
          <button
            onClick={save}
            disabled={busy || !!itemMissing}
            className="btn-accent w-full py-3.5"
          >
            {busy ? t("Menyimpan…", "Saving…") : t("Simpan", "Save")}
          </button>
          <FormHint missing={itemMissing} />
        </div>
      </Sheet>
    </div>
  );
}

/** `split` lays a long list out as two cards side by side on a wide screen,
 * so a row is never a name on the far left and a number a metre away. */
function ItemRows({
  items,
  onEdit,
  split = false,
}: {
  items: InventoryItem[];
  onEdit: (i: InventoryItem) => void;
  split?: boolean;
}) {
  const { lang, t } = useLang();
  const wide = useMinWidth(1440);
  if (split && wide && items.length > 7) {
    const half = Math.ceil(items.length / 2);
    return (
      <div className="grid grid-cols-2 items-start gap-6">
        <ItemRows items={items.slice(0, half)} onEdit={onEdit} />
        <ItemRows items={items.slice(half)} onEdit={onEdit} />
      </div>
    );
  }
  return (
    <ul className="group-card group-body">
      {items.map((item) => {
        const pill = riskPill(item, lang);
        return (
          <li key={item.id}>
            <button
              onClick={() => onEdit(item)}
              className="list-row list-row-action"
              style={{ ["--row-inset" as string]: "4.25rem" }}
            >
              <ItemIcon name={item.name} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{item.name}</p>
                <p className="ink-faint truncate text-xs">
                  {Number(item.sell_price) > 0
                    ? `${t("menu · jual", "menu · sell")} ${formatRupiah(item.sell_price)}${item.menu_category ? ` · ${item.menu_category}` : ""} · ${item.prep_station ? prepStationLabel(item.prep_station, lang) : t("tujuan belum diatur", "station not set")}`
                    : t("bahan baku", "ingredient")}
                </p>
                {/* Its own line, never truncated: on a phone this is the part the
                    owner came to read (which ingredient limits the item, the usage). */}
                {(item.made_to_order && item.limiting_ingredient) || (!item.made_to_order && item.avg_daily_usage) ? (
                  <p className="ink-faint text-xs">
                    {item.made_to_order
                      ? t(`terbatas bahan: ${item.limiting_ingredient}`, `limited by: ${item.limiting_ingredient}`)
                      : `~${formatQty(Number(item.avg_daily_usage).toFixed(1))} ${item.unit}/${t("hari", "day")}`}
                  </p>
                ) : null}
              </div>
              <div className="shrink-0 text-right">
                {item.made_to_order ? (
                  <p className="mb-0.5 text-sm font-semibold tabular-nums">
                    {item.servings_left === null || item.servings_left === undefined ? "–" : `${lang === "en" ? "~" : "±"}${item.servings_left}`}{" "}
                    <span className="ink-faint text-xs font-normal">{t("porsi", "servings")}</span>
                  </p>
                ) : (
                  <p className="mb-0.5 text-sm font-semibold tabular-nums">
                    {formatQty(item.current_stock)}{" "}
                    <span className="ink-faint text-xs font-normal">{item.unit}</span>
                  </p>
                )}
                <span className={pill.cls}>{pill.text}</span>
              </div>
              <RowChevron />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** A price in whole rupiah is typed grouped (150.000). A price saved with
 * cents (a cost per gram, say) keeps a plain decimal field, so opening and
 * saving the item never rounds it away. */
function PriceInput({ value, onValue, placeholder }: { value: string; onValue: (v: string) => void; placeholder: string }) {
  if (/^\d*$/.test(value))
    return <MoneyInput className="field" placeholder={placeholder} value={value} onValue={onValue} />;
  return (
    <input
      className="field tabular-nums"
      type="number"
      min="0"
      step="any"
      placeholder={placeholder}
      value={value}
      onChange={(e) => onValue(e.target.value)}
    />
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
    <p className="ink-soft -mt-1 text-[13px]" role="status">
      {t("Untung", "Profit")}{" "}
      <span className="font-semibold text-[color:var(--ink)] tabular-nums">{formatRupiah(gain)}</span>{" "}
      {t(`tiap ${unit}`, `per ${unit}`)}
      <span className="ink-faint">{t(` · ${pct}% dari harga jual`, ` · ${pct}% of sell price`)}</span>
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
