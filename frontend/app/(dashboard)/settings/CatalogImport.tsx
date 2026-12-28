"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconDownload, IconUpload } from "@/components/icons";
import { SaveError, usePressSave, useSaveErrorText } from "@/components/SaveError";
import { holdTaps } from "@/components/taps";
import { Plate } from "@/components/ui";
import { api, ApiError, getOwnerToken } from "@/lib/api";
import { showDecimal } from "@/lib/decimal";
import { useLang } from "@/lib/i18n";

/** One thing the file has otherwise than the café (backend: catalog_import.Difference).
 *  `becomes`: the stock that is stored, when dishes were sold since the download. */
type Difference = { item: string; part: string | null; field: string; now: string | boolean; file: string | boolean; unit: string | null; becomes?: string | null };
type Amount = { quantity: string; unit: string } | null;
type RecipeChange = { item: string; size: string | null; ingredient: string; before: Amount; after: Amount };
/** Nothing was saved yet: which numbers count? `file` is what was read when it was chosen:
 *  the browser refuses a file that was saved again since. `typed`: every number in the list
 *  was typed by the owner after the download, and nobody changed it in the app. */
type Question = { file: Blob; differences: Difference[]; recipes: RecipeChange[]; seen: string; again: boolean; typed?: boolean };
type Changed = Record<
  "items_new" | "items" | "variants_new" | "variants" | "modifiers_new" | "modifiers" | "uoms" | "conversions" | "recipe_lines",
  number
>;
type Counts = Record<
  "items_created" | "items_updated" | "variants" | "modifier_groups" | "modifiers" | "uoms" | "conversions" | "recipe_lines",
  number
>;
/** An older server sends the counts and `warnings`, no more. */
type Saved = Counts & { warnings?: string[]; notes?: string[]; changed?: Changed; recipes?: RecipeChange[]; kept?: number; new_items?: string[]; numbers?: Difference[] };
type Result = { tone: "good" | "bad" | "same"; message: string; named?: string; changes?: string[]; look?: string[]; notes?: string[] };

const MONEY = new Set(["sell_price", "cost_price", "price_delta"]);
/** More dishes or lines than this are folded away, so the two buttons stay in sight. */
const SHOWN = 6;

export function CatalogImport({ download, downloadError }: { download: (name: "catalog-template" | "catalog-export", filename: string) => void; downloadError: (name: string) => string | null }) {
  const { t, isEn, lang } = useLang();
  const errorText = useSaveErrorText();
  const now = usePressSave();
  const [busy, setBusy] = useState<"read" | "keep" | "file" | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [all, setAll] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const answer = useRef<HTMLDivElement>(null);

  // What came out of it may lie under the phone's menu bar.
  useEffect(() => {
    const el = answer.current;
    if (!el || (!question && !result)) return;
    el.style.scrollMargin = "88px 0 164px";
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: el.offsetHeight > window.innerHeight - 252 ? "start" : "nearest", behavior: calm ? "auto" : "smooth" });
  }, [question, result]);

  // The second half of a double tap is no answer to a list that nobody has read yet.
  useLayoutEffect(() => (question && answer.current ? holdTaps(answer.current, undefined, 1000) : undefined), [question]);

  async function choose(file: File) {
    setBusy("read");
    try {
      await send(new Blob([await file.arrayBuffer()]), "ask");
    } catch {
      setQuestion(null);
      setResult({ tone: "bad", message: t("Berkasnya tidak bisa dibaca. Simpan dan tutup dulu di Excel, lalu pilih lagi.", "The file could not be read. Save and close it in Excel, then choose it again.") });
      setBusy(null);
    }
  }

  async function send(file: Blob, numbers: "ask" | "keep" | "file", seen = "") {
    setBusy(numbers === "ask" ? "read" : numbers);
    setResult(null);
    now.clear();
    if (numbers === "ask") setQuestion(null);
    try {
      const data = await api<Saved>(`/api/catalog-import?numbers=${numbers}${seen ? `&seen=${encodeURIComponent(seen)}` : ""}`, { file, token: getOwnerToken() });
      setQuestion(null);
      setResult(told(data));
    } catch (e) {
      const asked = e instanceof ApiError && Array.isArray(e.now?.differences) ? (e.now as unknown as Omit<Question, "file">) : null;
      if (asked) {
        setAll(false);
        setQuestion({ ...asked, file });
        return;
      }
      const said = errorText(e, t("Impor gagal.", "Import failed."));
      // "… nothing saved. Sheet A row 2: … | Sheet A row 4: …": the outcome, then every problem.
      const parts = /^(.*?(?:disimpan|saved)\.)\s+(.+)$/s.exec(said);
      setResult({ tone: "bad", message: parts?.[1] ?? said, look: parts?.[2].split(" | ") });
    } finally {
      setBusy(null);
    }
  }

  function told(data: Saved): Result {
    const notes = data.notes ?? [];
    const look = (data.warnings ?? []).filter((w) => !notes.includes(w));
    const { items_created, items_updated, variants, modifier_groups, modifiers, uoms, conversions, recipe_lines } = data;
    if (![items_created, items_updated, variants, modifier_groups, modifiers, uoms, conversions, recipe_lines].some((n) => n > 0))
      return {
        tone: "bad",
        message: t(
          "Berkasnya kosong, jadi tidak ada yang disimpan. Isi datanya di bawah judul kolom, lalu impor lagi.",
          "The file is empty, so nothing was saved. Fill in the rows under the column titles, then import it again."
        ),
        look,
      };
    if (!data.changed)
      return {
        tone: "good",
        message: isEn
          ? `Saved: ${items_created} new items, ${items_updated} updated, ${variants} variants, ${modifier_groups} option groups (${modifiers} options), ` +
            `${uoms} units, ${conversions} conversions, ${recipe_lines} recipe lines.`
          : `Tersimpan: ${items_created} barang baru, ${items_updated} diperbarui, ${variants} varian, ${modifier_groups} kelompok pilihan (${modifiers} pilihan), ` +
            `${uoms} satuan, ${conversions} konversi, ${recipe_lines} baris resep.`,
        look,
        notes,
      };
    const c = data.changed;
    const s = (n: number) => (n === 1 ? "" : "s");
    const parts = (
      [
        [c.items_new, "barang baru", `new item${s(c.items_new)}`],
        [c.items, "barang diperbarui", `item${s(c.items)} updated`],
        [c.variants_new, "varian baru", `new variant${s(c.variants_new)}`],
        [c.variants, "varian diperbarui", `variant${s(c.variants)} updated`],
        [c.modifiers_new, "pilihan baru", `new option${s(c.modifiers_new)}`],
        [c.modifiers, "pilihan diperbarui", `option${s(c.modifiers)} updated`],
        [c.uoms, "satuan baru", `new unit${s(c.uoms)}`],
        [c.conversions, "konversi", `conversion${s(c.conversions)}`],
        [c.recipe_lines, "baris resep", `recipe line${s(c.recipe_lines)}`],
      ] as const
    )
      .filter(([n]) => n > 0)
      .map(([n, id, en]) => `${n} ${isEn ? en : id}`);
    const names = data.new_items ?? [];
    const rest = c.items_new - 3;
    const named = names.length
      ? `${t("Barang baru", "New items")}: ${rest > 1 ? t(`${names.slice(0, 3).join(", ")}, dan ${rest} lainnya`, `${names.slice(0, 3).join(", ")}, and ${rest} more`) : names.join(", ")}.`
      : undefined;
    const kept = data.kept ? t(" Angka yang sekarang tetap dipakai.", " Your present numbers stay.") : "";
    return {
      tone: parts.length ? "good" : "same",
      message: parts.length
        ? `${t("Tersimpan", "Saved")}: ${parts.join(", ")}.${kept}`
        : data.kept
          ? t("Tidak ada yang berubah. Angka yang sekarang tetap dipakai.", "Nothing changed. Your present numbers stay.")
          : t("Tidak ada yang berubah. Isi berkas sama dengan yang sekarang.", "Nothing changed. The file is the same as what you have now."),
      named,
      changes: [...(data.numbers ?? []).map(numberLine), ...(data.recipes ?? []).map(recipeLine)],
      look,
      notes,
    };
  }

  const label = (d: Difference) =>
    ({
      sell_price: t("Harga jual", "Sell price"),
      cost_price: t("Harga modal", "Cost price"),
      price_delta: t("Tambahan harga", "Extra price"),
      current_stock: t("Stok", "Stock"),
      reorder_threshold: t("Batas minimum", "Min stock"),
      factor: t("Isi", "Holds"),
      sku: "SKU",
      default_size: t("Varian utama", "Default variant"),
      is_default: t("Pilihan bawaan", "Default choice"),
      is_active: t("Dipakai", "In use"),
    })[d.field] ?? d.field;
  const value = (d: Difference, v: string | boolean) =>
    typeof v === "boolean"
      ? v ? t("ya", "yes") : t("tidak", "no")
      : MONEY.has(d.field)
        ? `Rp\u00a0${showDecimal(v, "price", lang)}`
        : d.unit
          ? `${showDecimal(v, "price", lang)}\u00a0${d.unit}`
          : v || t("kosong", "empty");

  /** "Es Kopi Susu: harga jual Rp 35.000 jadi Rp 32.000", so a wrong choice can be put right by hand. */
  function numberLine(d: Difference) {
    const name = `${d.item}${d.part ? `, ${d.part}` : ""}`;
    if (d.field === "is_active") return t(`${name}: dipakai lagi`, `${name}: in use again`);
    if (d.field === "is_default") return d.file ? t(`${name}: jadi pilihan bawaan`, `${name}: now the default choice`) : t(`${name}: bukan pilihan bawaan lagi`, `${name}: no longer the default choice`);
    const what = d.field === "sku" ? label(d) : label(d).toLowerCase();
    return `${name}: ${what} ${value(d, d.now)} ${t("jadi", "becomes")} ${value(d, d.becomes ?? d.file)}`;
  }

  /** "Es Kopi Susu: Gula Aren 25 g jadi 20 g", by name also when one goes out. */
  function recipeLine(c: RecipeChange) {
    const said = (a: NonNullable<Amount>) => `${showDecimal(a.quantity, "price", lang)}\u00a0${a.unit}`;
    const dish = `${c.item}${c.size ? ` (${c.size})` : ""}`;
    if (!c.after) return t(`${dish}: ${c.ingredient} keluar dari resep`, `${dish}: ${c.ingredient} is taken out of the recipe`);
    if (!c.before) return t(`${dish}: ${c.ingredient} masuk resep, ${said(c.after)}`, `${dish}: ${c.ingredient} is added to the recipe, ${said(c.after)}`);
    return t(`${dish}: ${c.ingredient} ${said(c.before)} jadi ${said(c.after)}`, `${dish}: ${c.ingredient} ${said(c.before)} becomes ${said(c.after)}`);
  }

  const dishes = new Map<string, Difference[]>();
  for (const d of question?.differences ?? []) dishes.set(d.item, [...(dishes.get(d.item) ?? []), d]);
  const names = [...dishes.keys()];
  const shown = all || names.length <= SHOWN + 1 ? names : names.slice(0, SHOWN);

  return (
    <section id="impor">
      <h2 className="mb-2 section-title">{t("Impor katalog", "Catalog import")}</h2>
      <Plate className="space-y-3.5 px-5 py-5 sm:px-6">
        <p className="ink-soft max-w-xl text-sm">
          {t(
            "Satu berkas Excel untuk seluruh menu dan bahan. Semua baris diperiksa dulu. Kalau ada yang salah, tidak ada yang disimpan dan setiap baris bermasalah disebutkan.",
            "One Excel workbook for your full menu and ingredients. Every row is checked first. If anything is wrong, nothing is saved and each problem is listed."
          )}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {(isEn
            ? ["Items", "Variants", "Modifiers", "Units", "Conversions", "Recipes"]
            : ["Barang", "Varian", "Pilihan", "Satuan", "Konversi", "Resep"]
          ).map((tab) => (
            <span key={tab} className="pill-quiet">
              {tab}
            </span>
          ))}
        </div>
        <p className="ink-soft max-w-xl text-sm">
          <span className="font-medium text-[color:var(--ink)]">{t("Mau ganti resep?", "Changing a recipe?")}</span>{" "}
          {t(
            "Unduh menu sekarang, ubah sheet Resep, lalu impor lagi. Jumlah 0 mengeluarkan bahan dari resep. Yang tidak ada di berkas tetap seperti sekarang.",
            "Download the current menu, change the Recipes sheet, then import it again. Quantity 0 takes an ingredient out of the recipe. What is not in the file stays as it is."
          )}
        </p>
        <div className="flex flex-wrap items-center gap-3 pt-0.5">
          <button
            onClick={() => download("catalog-export", isEn ? "menu-now.xlsx" : "menu-sekarang.xlsx")}
            className="btn-quiet min-h-[44px] px-4 py-2.5 text-sm xl:min-h-0"
          >
            <IconDownload className="h-4 w-4" /> {t("Unduh menu sekarang", "Download current menu")}
          </button>
          <button
            onClick={() => download("catalog-template", isEn ? "catalog-template.xlsx" : "template-katalog.xlsx")}
            className="btn-quiet min-h-[44px] px-4 py-2.5 text-sm xl:min-h-0"
          >
            <IconDownload className="h-4 w-4" /> {t("Unduh template-katalog.xlsx", "Download catalog-template.xlsx")}
          </button>
          {/* Straight under its own button on a phone, under both when they share a row. */}
          <div className="w-full empty:hidden sm:order-last">
            <SaveError text={downloadError("catalog-export") ?? downloadError("catalog-template")} />
          </div>
          <label className="btn-accent min-h-[44px] cursor-pointer px-4 py-2.5 text-sm focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[color:var(--accent)] xl:min-h-0">
            {busy === "read" ? t("Memeriksa…", "Checking…") : (
              <>
                <IconUpload className="h-4 w-4" /> {t("Impor berkas Excel", "Import Excel file")}
              </>
            )}
            <input
              type="file"
              accept=".xlsx"
              className="sr-only"
              disabled={busy !== null}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void choose(file);
              }}
            />
          </label>
        </div>

        <div ref={answer} className="max-w-xl space-y-3 empty:hidden">
          {question && (
            <div className="surface-inset rounded-2xl px-4 py-4 text-sm" role="status" data-import-question>
              <p className="font-medium">
                {question.again
                  ? t("Barusan ada angka yang berubah lagi, jadi belum ada yang disimpan. Ini daftar terbarunya.", "Some numbers changed again just now, so nothing is saved yet. This is the latest list.")
                  : t(`Belum disimpan. ${names.length} barang angkanya beda dengan di berkas.`, `Not saved yet. ${names.length} item${names.length === 1 ? " has" : "s have"} other numbers in the file.`)}
              </p>
              <table className="mt-3 w-full table-fixed">
                <thead>
                  <tr className="ink-faint text-left text-xs">
                    <th className="w-[32%] pb-1 font-medium" />
                    <th className="pb-1 pl-2 text-right font-medium">{t("Sekarang", "Now")}</th>
                    <th className="pb-1 pl-2 text-right font-medium">{t("Di berkas", "In the file")}</th>
                  </tr>
                </thead>
                {shown.map((name) => (
                  <tbody key={name} className="border-t border-[color:var(--hairline)] align-top [overflow-wrap:anywhere]">
                    <tr>
                      <th colSpan={3} scope="rowgroup" className="pt-2.5 text-left font-medium">
                        {name}
                      </th>
                    </tr>
                    {dishes.get(name)!.flatMap((d, i) => [
                      <tr key={i} className="[&:last-child>td]:pb-2.5">
                        <td className="ink-soft py-0.5">
                          {d.part && <span className="block">{d.part}</span>}
                          {label(d)}
                        </td>
                        <td className="py-0.5 pl-2 text-right align-bottom font-medium tabular-nums">{value(d, d.now)}</td>
                        <td className="ink-soft py-0.5 pl-2 text-right align-bottom tabular-nums">{value(d, d.file)}</td>
                      </tr>,
                      d.becomes != null && (
                        <tr key={`${i} becomes`} className="[&:last-child>td]:pb-2.5">
                          <td colSpan={3} className="ink-soft pb-0.5 text-right text-xs">
                            {t(`Jadi ${value(d, d.becomes)}, sudah dihitung dengan yang terjual dan masuk sejak diunduh.`, `Becomes ${value(d, d.becomes)}, counting what was sold and received since the download.`)}
                          </td>
                        </tr>
                      ),
                    ])}
                  </tbody>
                ))}
              </table>
              {shown.length < names.length && (
                <button onClick={() => setAll(true)} className="btn-quiet mt-1 min-h-[44px] w-full px-4 py-2 text-sm xl:min-h-0">
                  {t(`Lihat ${names.length - shown.length} barang lainnya`, `Show ${names.length - shown.length} more items`)}
                </button>
              )}
              {question.recipes.length > 0 && (
                <div className="mt-3 border-t border-[color:var(--hairline)] pt-3">
                  <p className="font-medium">{t("Resep yang ikut berubah", "Recipes that change too")}</p>
                  <Lines key={question.seen} of={question.recipes.map(recipeLine)} fold />
                </div>
              )}
              <div className="mt-4 space-y-2">
                <button onClick={() => void send(question.file, "keep")} disabled={busy !== null} className={`${question.typed ? "btn-quiet" : "btn-accent"} min-h-[44px] w-full px-4 py-2.5 text-sm`}>
                  {busy === "keep" ? t("Menyimpan…", "Saving…") : t("Tetap pakai angka sekarang", "Keep my present numbers")}
                </button>
                {!question.typed && (
                  <p className="ink-soft text-xs">
                    {t("Disarankan. Resep dan semua yang baru di berkas tetap disimpan.", "Recommended. Recipes and everything new in the file are still saved.")}
                  </p>
                )}
                <button onClick={() => void send(question.file, "file", question.seen)} disabled={busy !== null} className={`${question.typed ? "btn-accent" : "btn-quiet"} min-h-[44px] w-full px-4 py-2.5 text-sm`}>
                  {busy === "file" ? t("Menyimpan…", "Saving…") : t("Pakai semua angka dari berkas", "Use all numbers from the file")}
                </button>
                {question.typed && (
                  <p className="ink-soft text-xs">
                    {t("Disarankan. Ini angka yang kamu ubah di berkas. Resep dan semua yang baru ikut disimpan.", "Recommended. These are the numbers you changed in the file. Recipes and everything new are saved too.")}
                  </p>
                )}
              </div>
            </div>
          )}
          {result && (
            <>
              <div className={`${result.tone === "same" ? "surface-inset rounded-2xl px-4 py-3 text-sm font-medium" : `notice notice-${result.tone}`}`} role={result.tone === "bad" ? "alert" : "status"}>
                <p>{result.message}</p>
                {result.tone === "bad" && <Lines of={result.look} />}
                {result.named && <p className="mt-1 font-normal [overflow-wrap:anywhere]">{result.named}</p>}
                <Lines of={result.changes} fold />
              </div>
              {result.tone !== "bad" && !!result.look?.length && (
                <div className="notice notice-warn" role="status">
                  <p>{t("Perlu dilihat lagi:", "Please check:")}</p>
                  <Lines of={result.look} />
                </div>
              )}
              {!!result.notes?.length && (
                <div className="surface-inset ink-soft rounded-2xl px-4 py-3 text-sm">
                  <Lines of={result.notes} first fold />
                </div>
              )}
            </>
          )}
        </div>
      </Plate>
    </section>
  );
}

/** `fold`: a long list shows its first lines and a button for the rest. */
function Lines({ of, first = false, fold = false }: { of?: string[]; first?: boolean; fold?: boolean }) {
  const { t } = useLang();
  const [all, setAll] = useState(false);
  if (!of?.length) return null;
  const shown = !fold || all || of.length <= SHOWN + 1 ? of : of.slice(0, SHOWN);
  const rest = of.length - shown.length;
  return (
    <>
      <ul className={`${first ? "" : "mt-2 "}list-disc space-y-1 pl-4 font-normal [overflow-wrap:anywhere]`}>
        {shown.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
      {rest > 0 && (
        <button onClick={() => setAll(true)} className="btn-quiet mt-2 min-h-[44px] w-full px-4 py-2 text-sm xl:min-h-0">
          {t(`Lihat ${rest} lainnya`, `Show ${rest} more`)}
        </button>
      )}
    </>
  );
}
