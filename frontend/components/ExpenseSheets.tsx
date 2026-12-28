"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { already } from "@/lib/api";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { formatRupiah } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import { useSaveErrorText } from "@/components/SaveError";
import { PhotoError, readPhoto, todayIso, type Photo } from "@/lib/photo";
import type { InventoryItem } from "@/lib/types";
import { MoneyInput, Sheet } from "@/components/ui";
import { DateRangePicker } from "@/components/DateRangePicker";
import { Select } from "@/components/Select";
import { FormHint, missingText } from "@/components/FormHint";
import { DecimalInput, DecimalNote } from "@/components/DecimalInput";
import { isDoubtful } from "@/lib/decimal";
import { IconAlert, IconCamera, IconCheck, IconClose } from "@/components/icons";

export const EXPENSE_CATEGORIES: { value: string; label: string }[] = [
  { value: "bahan baku", label: "Bahan baku" },
  { value: "operasional", label: "Operasional" },
  { value: "gaji", label: "Gaji & upah" },
  { value: "sewa", label: "Sewa" },
  { value: "listrik", label: "Listrik, air & gas" },
  { value: "pemasaran", label: "Pemasaran" },
  { value: "lainnya", label: "Lainnya" },
];

export const EXPENSE_CATEGORIES_EN: { value: string; label: string }[] = [
  { value: "bahan baku", label: "Ingredients & supplies" },
  { value: "operasional", label: "Operations" },
  { value: "gaji", label: "Wages & salaries" },
  { value: "sewa", label: "Rent" },
  { value: "listrik", label: "Utilities" },
  { value: "pemasaran", label: "Marketing" },
  { value: "lainnya", label: "Other" },
];

export function expenseCategoriesFor(lang: Lang): { value: string; label: string }[] {
  return lang === "en" ? EXPENSE_CATEGORIES_EN : EXPENSE_CATEGORIES;
}

export function expenseCategoryLabel(value: string | null, lang: Lang): string {
  const list = expenseCategoriesFor(lang);
  return list.find((c) => c.value === value)?.label ?? value ?? (lang === "en" ? "Other" : "Lainnya");
}

function PhotoPicker({ photo, onPhoto, label }: { photo: Photo | null; onPhoto: (p: Photo | null) => void; label: string }) {
  const { t } = useLang();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      {photo ? (
        <div className="surface-inset flex items-center gap-3 rounded-2xl p-2">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={photo.previewUrl} alt={t("Foto nota", "Receipt photo")} className="h-14 w-14 rounded-xl object-cover" />
          <span className="ink-soft min-w-0 flex-1 text-sm">
            {t("Foto terlampir", "Photo attached")} · {Math.max(1, Math.round(photo.bytes / 1024))} KB
          </span>
          <button
            type="button"
            onClick={() => onPhoto(null)}
            className="icon-btn ink-soft h-11 w-11 rounded-full"
            aria-label={t("Hapus foto", "Remove photo")}
          >
            <IconClose className="h-5 w-5" />
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => input.current?.click()} className="btn-quiet w-full py-3 text-sm">
          <IconCamera className="h-[18px] w-[18px]" /> {label}
        </button>
      )}
      <input
        ref={input}
        type="file"
        accept="image/*"
        aria-label={label}
        className="sr-only"
        tabIndex={-1}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          try {
            setError(null);
            onPhoto(await readPhoto(file));
          } catch (err) {
            setError(err instanceof PhotoError ? err.message : t("Foto tidak bisa dibuka.", "Could not open photo."));
          }
        }}
      />
      {error && <p className="mt-1.5 text-[13px] text-[color:var(--bad)]">{error}</p>}
    </div>
  );
}

export function AddExpenseSheet({
  open,
  onClose,
  onSaved,
  initialPhoto = null,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: (message: string) => void;
  initialPhoto?: Photo | null;
}) {
  const { lang, t } = useLang();
  const categories = expenseCategoriesFor(lang);
  const mutate = useOwnerMutation();
  const errorText = useSaveErrorText();
  const [amount, setAmount] = useState("");
  const [category, setCategory] = useState("");
  const [day, setDay] = useState(todayIso());
  const [note, setNote] = useState("");
  const [photo, setPhoto] = useState<Photo | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setAmount("");
    setCategory("");
    setDay(todayIso());
    setNote("");
    setPhoto(initialPhoto);
    setSubmitted(false);
    setError(null);
  }, [open, initialPhoto]);

  const value = Number(amount || 0);
  const missing = missingText(
    t("Isi", "Enter"),
    [!(value > 0) && t("jumlah", "amount"), !category && t("jenis pengeluaran", "expense category")],
    lang
  );
  const future = day > todayIso();
  const hintMsg = future ? t("Tanggal tidak boleh setelah hari ini", "Date cannot be in the future") : missing;

  async function save() {
    if (busy) return;
    if (missing || future) {
      setSubmitted(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await mutate("/api/expenses", {
        amount: value,
        category,
        occurred_on: day || null,
        description: note.trim() || null,
        ...(photo ? { image_base64: photo.base64, mime_type: photo.mime } : {}),
      });
      // Stored by an earlier press: SavedEarlier says that, with the time.
      onSaved(already(saved) ? "" : t(`Pengeluaran ${formatRupiah(value, lang)} dicatat`, `Expense of ${formatRupiah(value, lang)} recorded`));
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      open={open}
      dirty={!busy && (value > 0 || category !== "" || note.trim() !== "" || photo !== initialPhoto)}
      onClose={() => !busy && onClose()}
      title={t("Tambah pengeluaran", "Add expense")}
      footer={
        <div>
          {error && (
            <p className="notice notice-bad mb-3" role="alert">
              {error}
            </p>
          )}
          <button
            onClick={save}
            disabled={busy}
            data-incomplete={missing || future ? "true" : undefined}
            className="btn-accent w-full py-3.5"
          >
            {busy
              ? t("Menyimpan…", "Saving…")
              : value > 0
                ? t(`Simpan ${formatRupiah(value, lang)}`, `Save ${formatRupiah(value, lang)}`)
                : t("Simpan pengeluaran", "Save expense")}
          </button>
          <FormHint
            missing={hintMsg}
            className={submitted && hintMsg ? "!text-[color:var(--bad)] font-medium" : ""}
          />
        </div>
      }
    >
      <div className="space-y-4">
        <label className="block">
          <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jumlah (Rp)", "Amount (Rp)")}</span>
          <MoneyInput
            autoFocus
            className="field py-3 text-2xl font-semibold"
            placeholder="0"
            aria-invalid={submitted && !(value > 0) ? true : undefined}
            required
            value={amount}
            onValue={setAmount}
          />
        </label>
        <div>
          <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jenis", "Category")}</span>
          <div
            className={`flex flex-wrap gap-2 ${submitted && !category ? "rounded-2xl p-1.5 -m-1.5 ring-1 ring-[color:var(--bad)]" : ""}`}
            role="group"
            aria-label={t("Jenis pengeluaran", "Expense category")}
          >
            {categories.map((c) => (
              <button
                key={c.value}
                type="button"
                onClick={() => setCategory(c.value)}
                aria-pressed={category === c.value}
                className="choice-chip"
              >
                {category === c.value && <IconCheck className="h-3.5 w-3.5" />}
                {c.label}
              </button>
            ))}
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Tanggal", "Date")}</span>
            <DateRangePicker
              single
              variant="field"
              placeholder={t("Hari ini", "Today")}
              since={day}
              until={day}
              max={todayIso()}
              onChange={(d) => setDay(d)}
            />
          </label>
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">
              {t("Catatan (opsional)", "Note (optional)")}
            </span>
            <input
              className="field"
              maxLength={200}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t("mis. isi ulang gas", "e.g. gas cylinder refill")}
            />
          </label>
        </div>
        <PhotoPicker
          photo={photo}
          onPhoto={setPhoto}
          label={t("Lampirkan foto nota (opsional)", "Attach receipt photo (optional)")}
        />
      </div>
    </Sheet>
  );
}

// ── Foto nota: read, check, confirm ─────────────────────────────────────────

type DraftLine = { name_read: string; quantity: string; unit_read: string; unit_price: string; line_total: string; item_id?: string; reason?: string; candidates?: string[] };
type Draft = {
  supplier_text: string;
  supplier_name: string | null;
  date: string;
  total_amount: string;
  matched: (DraftLine & { item_id: string; item_name: string })[];
  questions: (DraftLine & { reason: string; candidates: string[] })[];
  confidence: string | null;
  ambiguities: string[];
};
type ScanOut = { image_path: string; parsed: Record<string, unknown>; draft: Draft };
type ConfirmOut = { goods_receipt_number: number | null; stocked: string[]; skipped: string[]; expense_amount: string };

type EditLine = {
  key: string;
  name: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  lineTotal: string;
  target: string;
  reason: string | null;
};

const SKIP = "__cost_only__";
const num = (s: string) => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};
const whole = (s: string) => String(Math.round(num(s)));

function toLines(d: Draft): EditLine[] {
  let k = 0;
  const base = (l: DraftLine) => ({
    key: `l${++k}`,
    name: l.name_read,
    quantity: String(Number(l.quantity)),
    unit: l.unit_read,
    unitPrice: whole(l.unit_price),
    lineTotal: whole(l.line_total),
  });
  return [
    ...d.matched.map((m) => ({ ...base(m), target: m.item_id, reason: null })),
    ...d.questions.map((q) => ({ ...base(q), target: q.item_id ?? "", reason: q.reason })),
  ];
}

export function NotaScanButton({ onSaved, onManual }: { onSaved: (message: string) => void; onManual: (photo: Photo | null) => void }) {
  const { lang, t } = useLang();
  const input = useRef<HTMLInputElement>(null);
  const mutate = useOwnerMutation();
  const errorText = useSaveErrorText();
  const [photo, setPhoto] = useState<Photo | null>(null);
  const [phase, setPhase] = useState<"idle" | "reading" | "check" | "failed">("idle");
  const [scan, setScan] = useState<ScanOut | null>(null);
  const [lines, setLines] = useState<EditLine[]>([]);
  const [supplier, setSupplier] = useState("");
  const [notaDate, setNotaDate] = useState("");
  const [total, setTotal] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const items = useOwnerData<InventoryItem[]>(phase === "check" ? "/api/items" : null);

  /** Which reading is awaited: one that was closed may not open the page's window again. */
  const reading = useRef(0);

  async function read(p: Photo) {
    const mine = ++reading.current;
    setPhoto(p);
    setPhase("reading");
    setError(null);
    try {
      const out = await mutate<ScanOut>("/api/receipts/scan", { image_base64: p.base64, mime_type: p.mime });
      if (mine !== reading.current) return;
      setScan(out);
      setLines(toLines(out.draft));
      setSupplier(out.draft.supplier_name ?? out.draft.supplier_text ?? "");
      setNotaDate(/^\d{4}-\d{2}-\d{2}$/.test(out.draft.date) && out.draft.date <= todayIso() ? out.draft.date : todayIso());
      setTotal(whole(out.draft.total_amount));
      setPhase("check");
    } catch (e) {
      if (mine !== reading.current) return;
      setError(errorText(e, t("Foto belum bisa dibaca. Coba lagi.", "Could not read photo. Try again.")));
      setPhase("failed");
    }
  }

  function close() {
    if (busy) return;
    reading.current++;
    setPhase("idle");
    setScan(null);
    setError(null);
  }

  const itemOptions = useMemo(
    () => [
      { value: SKIP, label: t("Tidak masuk stok (biaya saja)", "Skip stock (expense only)") },
      // Until the list is in, what the reading matched keeps its name.
      ...(items.data?.map((i) => ({ value: i.id, label: `${i.name} (${i.unit})` })) ??
        [...new Map((scan?.draft.matched ?? []).map((m) => [m.item_id, m.item_name]))].map(([value, label]) => ({ value, label }))),
    ],
    [items.data, scan, t]
  );
  const stocked = lines.filter((l) => l.target && l.target !== SKIP);
  const stockedValue = stocked.reduce((s, l) => s + num(l.lineTotal), 0);
  const totalValue = num(total);
  const badLine = lines.find((l) => !l.name.trim() || !(num(l.quantity) > 0));
  const unitOf = (l: EditLine) => l.unit.trim() || (items.data?.find((i) => i.id === l.target)?.unit ?? "");
  const doubtful = lines.find((l) => isDoubtful(l.quantity, unitOf(l)));
  const missing = badLine
    ? t(
        `Isi nama dan jumlah "${badLine.name.trim() || "baris kosong"}"`,
        `Enter name and quantity for "${badLine.name.trim() || "empty line"}"`
      )
    : doubtful
      ? t(`Perjelas dulu jumlah "${doubtful.name.trim()}"`, `Make the quantity of "${doubtful.name.trim()}" clear first`)
      : stocked.length === 0 && !(totalValue > 0)
        ? t("Isi total nota, atau pilih barang yang masuk stok", "Enter the receipt total or match an item to stock")
        : notaDate > todayIso()
          ? t("Tanggal nota tidak boleh setelah hari ini", "Receipt date cannot be in the future")
          : null;
  const needsCheck = scan && (scan.draft.confidence !== "high" || scan.draft.ambiguities.length > 0);

  async function confirm() {
    if (!scan || missing || busy) return;
    setBusy(true);
    setError(null);
    try {
      const out = await mutate<ConfirmOut>("/api/receipts/confirm", {
        image_path: scan.image_path,
        supplier: supplier.trim(),
        nota_date: notaDate || null,
        total_amount: totalValue,
        lines: lines.map((l) => ({
          name: l.name.trim(),
          quantity: num(l.quantity),
          unit: l.unit.trim(),
          unit_price: num(l.unitPrice),
          line_total: num(l.lineTotal),
          ...(l.target && l.target !== SKIP ? { item_id: l.target } : { skip: true }),
        })),
      });
      // Meant for the stock, but the server could not add it: the unit does not fit the item.
      const left = stocked.map((l) => l.name.trim()).filter((n) => out.skipped?.includes(n));
      const parts = [
        out.stocked.length
          ? t(`${out.stocked.length} barang masuk stok`, `${out.stocked.length} ${out.stocked.length === 1 ? "item" : "items"} added to stock`)
          : null,
        Number(out.expense_amount) > 0
          ? t(
              `${formatRupiah(out.expense_amount, lang)} dicatat sebagai pengeluaran`,
              `${formatRupiah(out.expense_amount, lang)} recorded as expense`
            )
          : null,
        left.length
          ? t(`"${left.join('", "')}" belum masuk stok, cek satuannya`, `"${left.join('", "')}" not added to stock, check the unit`)
          : null,
      ].filter(Boolean);
      onSaved(already(out) ? "" : t(`Nota tersimpan${parts.length ? ": " + parts.join(", ") : ""}.`, `Receipt saved${parts.length ? ": " + parts.join(", ") : ""}.`));
      setPhase("idle");
      setScan(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const set = (key: string, patch: Partial<EditLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  /** A line's quantity or price changed: its total follows, once both are known. */
  const setCount = (l: EditLine, patch: Pick<Partial<EditLine>, "quantity" | "unitPrice">) => {
    const next = { ...l, ...patch };
    const total = Number(next.quantity) * num(next.unitPrice);
    set(l.key, { ...patch, ...(total > 0 ? { lineTotal: whole(String(total)) } : {}) });
  };

  return (
    <>
      <button onClick={() => input.current?.click()} className="btn-accent px-4 py-2.5 text-sm">
        <IconCamera className="h-[18px] w-[18px]" /> {t("Foto nota", "Scan receipt")}
      </button>
      <input
        ref={input}
        type="file"
        accept="image/*"
        aria-label={t("Foto nota", "Scan receipt")}
        className="sr-only"
        tabIndex={-1}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setPhoto(null); // the one before is not what a failure is about
          try {
            await read(await readPhoto(file));
          } catch (err) {
            setError(err instanceof PhotoError ? err.message : t("Foto tidak bisa dibuka.", "Could not open photo."));
            setPhase("failed");
          }
        }}
      />

      <Sheet
        open={phase === "reading" || phase === "failed"}
        onClose={close}
        title={phase === "reading" ? t("Membaca nota…", "Reading receipt…") : t("Nota belum terbaca", "Could not read receipt")}
      >
        <div className="space-y-4">
          {photo && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={photo.previewUrl} alt={t("Foto nota", "Receipt photo")} className="mx-auto max-h-56 rounded-2xl object-contain" />
          )}
          {phase === "reading" ? (
            <p className="ink-soft text-center text-sm" role="status">
              {t(
                "Biasanya 5–15 detik. Belum ada yang disimpan — kamu periksa dulu hasilnya.",
                "Usually takes 5–15 seconds. Nothing is saved until you review and confirm."
              )}
            </p>
          ) : (
            <>
              <p className="notice notice-bad" role="alert">{error}</p>
              <div className="flex gap-2">
                {photo && (
                  <button onClick={() => void read(photo)} className="btn-quiet flex-1 py-3 text-sm">
                    {t("Coba baca lagi", "Try scanning again")}
                  </button>
                )}
                <button
                  onClick={() => {
                    const p = photo;
                    close();
                    onManual(p);
                  }}
                  className="btn-accent flex-1 py-3 text-sm"
                >
                  {t("Catat manual", "Enter manually")}
                </button>
              </div>
            </>
          )}
        </div>
      </Sheet>

      <Sheet
        open={phase === "check" && scan !== null}
        dirty={!busy}
        onClose={close}
        title={t("Periksa nota", "Review receipt")}
        footer={
          scan ? (
            <div>
              {error && (
                <p className="notice notice-bad mb-3" role="alert">
                  {error}
                </p>
              )}
              <button onClick={confirm} disabled={!!missing || busy} className="btn-accent w-full py-3.5">
                {busy ? t("Menyimpan…", "Saving…") : t("Simpan nota", "Save receipt")}
              </button>
              <FormHint missing={missing} />
            </div>
          ) : undefined
        }
      >
        {scan && (
          <div className="space-y-4">
            <div className="flex items-start gap-3">
              {photo && (
                <a href={photo.previewUrl} target="_blank" rel="noreferrer" className="shrink-0" title={t("Buka foto", "Open photo")}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={photo.previewUrl} alt={t("Foto nota", "Receipt photo")} className="h-20 w-16 rounded-xl object-cover" />
                </a>
              )}
              <p className="ink-soft text-sm">
                {t(
                  "Cocokkan dengan nota. Baris yang dipilih barangnya masuk stok; sisanya dicatat sebagai biaya. Belum ada yang disimpan sampai kamu tekan Simpan.",
                  "Check against the paper receipt. Matched lines go into stock; unmatched lines are booked as expense only. Nothing is saved until you tap Save."
                )}
              </p>
            </div>
            {needsCheck && (
              <div className="notice notice-warn text-sm" role="alert">
                <p className="flex items-center gap-1.5 font-semibold">
                  <IconAlert className="h-4 w-4" />{" "}
                  {t("Ada bagian yang kurang jelas — cek lagi", "Some lines were unclear — please double-check")}
                </p>
                {scan.draft.ambiguities.length > 0 && (
                  <ul className="mt-1 list-disc pl-5 font-normal">
                    {scan.draft.ambiguities.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {t("Toko / supplier", "Shop / supplier")}
                </span>
                <input className="field" maxLength={120} value={supplier} onChange={(e) => setSupplier(e.target.value)} />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {t("Tanggal nota", "Receipt date")}
                </span>
                <DateRangePicker
                  single
                  variant="field"
                  placeholder={t("Tanggal di nota", "Date on receipt")}
                  since={notaDate}
                  until={notaDate}
                  max={todayIso()}
                  onChange={(d) => setNotaDate(d)}
                />
              </label>
            </div>

            {items.error && !items.data && (
              <p className="notice notice-bad flex flex-wrap items-center justify-between gap-2" role="alert">
                {t("Daftar barang belum bisa dimuat.", "Could not load your items.")}
                <button type="button" onClick={items.reload} className="chip-btn">
                  {t("Coba lagi", "Try again")}
                </button>
              </p>
            )}
            <ul>
              {lines.map((l) => {
                const toStock = !!l.target && l.target !== SKIP;
                return (
                  <li key={l.key} className="hairline-t py-4">
                    <div className="grid grid-cols-[minmax(0,1fr)_5rem_4.5rem] gap-2">
                      <input className="field py-2 text-sm max-xl:min-h-[44px] font-medium" aria-label={t("Nama barang", "Item name")} value={l.name} onChange={(e) => set(l.key, { name: e.target.value })} />
                      <DecimalInput className="field py-2 text-sm max-xl:min-h-[44px]" note={false} unit={unitOf(l)} aria-label={t("Jumlah", "Quantity")} value={l.quantity} onValue={(v) => setCount(l, { quantity: v })} />
                      <input className="field py-2 text-sm max-xl:min-h-[44px]" aria-label={t("Satuan", "Unit")} placeholder={t("satuan", "unit")} value={l.unit} onChange={(e) => set(l.key, { unit: e.target.value.slice(0, 20) })} />
                    </div>
                    <DecimalNote value={l.quantity} unit={unitOf(l)} />
                    <div className="mt-2 grid grid-cols-2 gap-2">
                      <label className="block">
                        <span className="ink-soft mb-1 block text-[13px]">{t("Harga satuan", "Unit price")}</span>
                        <MoneyInput className="field py-2 text-sm max-xl:min-h-[44px]" value={l.unitPrice} onValue={(v) => setCount(l, { unitPrice: v })} />
                      </label>
                      <label className="block">
                        <span className="ink-soft mb-1 block text-[13px]">{t("Total baris", "Line total")}</span>
                        <MoneyInput className="field py-2 text-sm max-xl:min-h-[44px]" value={l.lineTotal} onValue={(v) => set(l.key, { lineTotal: v })} />
                      </label>
                    </div>
                    <div className="mt-2">
                      <span className="ink-soft mb-1 block text-[13px]">{t("Masuk stok sebagai", "Receive into stock as")}</span>
                      <Select
                        variant="field"
                        allowEmpty={false}
                        ariaLabel={t(`Barang untuk ${l.name}`, `Stock item for ${l.name}`)}
                        options={itemOptions}
                        value={l.target || SKIP}
                        onChange={(v) => set(l.key, { target: v, reason: null })}
                      />
                      {l.reason && !toStock && (
                        <p className="mt-1.5 text-[13px]" style={{ color: "var(--warn)" }}>
                          {t("Tidak cocok otomatis", "Not matched automatically")}: {l.reason}
                        </p>
                      )}
                      {l.reason && toStock && (
                        <p className="mt-1.5 text-[13px]" style={{ color: "var(--warn)" }}>
                          {t("Perlu dicek", "Needs review")}: {l.reason}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>

            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                {t("Total nota (Rp)", "Receipt total (Rp)")}
              </span>
              <MoneyInput className="field py-3 text-xl font-semibold" value={total} onValue={setTotal} />
            </label>
            <p className="ink-soft text-sm tabular-nums">
              {stocked.length} {t("baris masuk stok", stocked.length === 1 ? "line into stock" : "lines into stock")} ({formatRupiah(stockedValue, lang)}) ·{" "}
              {formatRupiah(Math.max(0, totalValue - stockedValue), lang)}{" "}
              {t("dicatat sebagai biaya lain", "booked as other expense")}
            </p>
          </div>
        )}
      </Sheet>
    </>
  );
}
