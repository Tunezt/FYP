"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Hint, Sheet, SheetBody, Stepper, Tick } from "@/components/pos/parts";
import { PosPhoto } from "@/components/pos/PosPhoto";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import {
  groupRule,
  hasSizeChoice,
  missingChoices,
  missingMessage,
  selectedModifiers,
  selectedVariant,
  toggleModifier,
  unitPrice,
  type Product,
  type Selection,
} from "@/lib/choices";
import { sizeOut } from "@/lib/still-there";

import { itemNoteKind, quickNotesFor, toggleQuickNote } from "@/components/pos/posNotes";

/** Till-only product options sheet (leaves shared ProductPicker.tsx untouched
 *  for the guest QR menu in U1). Uses the exact same @/lib/choices rules,
 *  tuned for landscape tablet speed: 3-column grids for 3-option groups (no
 *  orphaned row), category-aware 1-tap quick-note chips, 62px targets, and the
 *  total and "Tambah" pinned under the thumb. */
export function PosProductPicker({
  product,
  category,
  initial,
  editing = false,
  roomOf = () => 99,
  meta,
  onSubmit,
  onRemove,
  onClose,
}: {
  product: Product;
  category?: string | null;
  initial: Selection;
  editing?: boolean;
  /** How many of the chosen size there still are; null while none is chosen. */
  roomOf?: (variantId: string | null) => number;
  meta?: string;
  onSubmit: (sel: Selection) => void;
  onRemove?: () => void;
  onClose: () => void;
}) {
  const { lang, t } = useLang();
  const [sel, setSel] = useState<Selection>(initial);
  const [attempted, setAttempted] = useState(false);
  const options = useRef<HTMLDivElement>(null);
  const noteId = useId();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const variant = selectedVariant(product, sel);
  const mods = selectedModifiers(product, sel);
  const missing = missingChoices(product, sel, lang);
  const explain = missingMessage(missing, lang);
  const unit = unitPrice(product, sel);
  const maxQty = roomOf(variant?.id ?? null);
  const cappedQty = Math.min(sel.qty, Math.max(1, maxQty));
  const ready = missing.length === 0 && maxQty > 0;
  const base = Number(variant?.sell_price ?? product.sell_price);
  const noteKind = itemNoteKind({ name: product.name, menu_category: category, modifier_groups: product.modifier_groups });
  const { chips: quickNotes, placeholder: notePlaceholder } = quickNotesFor(noteKind, lang);

  const required = [hasSizeChoice(product), ...product.modifier_groups.map((g) => groupRule(g).required)].some(Boolean);

  return (
    <Sheet
      z={55}
      media={<PosPhoto name={product.name} size="lg" />}
      title={product.name}
      sub={
        <span className="tabular-nums">
          {hasSizeChoice(product) && !variant
            ? `${t("dari", "from")} ${formatRupiah(Math.min(...product.variants.map((v) => Number(v.sell_price))))}`
            : formatRupiah(base)}
          {meta ? ` · ${meta}` : ""}
        </span>
      }
      onClose={onClose}
      footer={
        <>
          <div className="till-line pt-3" />
          <p className="ink-soft truncate text-right text-[14px] font-medium tabular-nums">
            {variant || !hasSizeChoice(product) ? formatRupiah(base) : t("pilih ukuran", "select size")}
            {mods
              .filter((m) => Number(m.price_delta) !== 0)
              .map((m) => ` + ${formatRupiah(m.price_delta)}`)
              .join("")}
            {cappedQty > 1 ? ` × ${cappedQty}` : ""}
          </p>
          <div className="flex items-center justify-between gap-4">
            <Stepper
              qty={cappedQty}
              max={maxQty}
              onChange={(d) => setSel((cur) => ({ ...cur, qty: Math.max(1, Math.min(maxQty, Math.min(cur.qty, Math.max(1, maxQty)) + d)) }))}
              label={t("Jumlah", "Quantity")}
              less={t("Kurangi jumlah", "Decrease quantity")}
              more={t("Tambah jumlah", "Increase quantity")}
            />
            <p className="text-[28px] font-bold leading-[1.2] tabular-nums tracking-[-0.03em]">{formatRupiah(unit * cappedQty)}</p>
          </div>
          <div className="mt-3 flex gap-3">
            {editing && onRemove && (
              <button type="button" onClick={onRemove} className="till-btn till-btn-lg" data-tone="bad">
                {t("Hapus", "Remove")}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (ready) return onSubmit({ ...sel, qty: cappedQty, notes: sel.notes.trim() });
                setAttempted(true);
                const first = options.current?.querySelector("[data-missing]");
                first?.scrollIntoView({ block: "nearest" });
                first?.querySelector("button")?.focus({ preventScroll: true });
              }}
              disabled={maxQty <= 0}
              aria-disabled={!ready || undefined}
              className="till-btn till-btn-lg flex-1"
              data-tone="primary"
            >
              {editing ? t("Simpan perubahan", "Save changes") : t("Tambah ke pesanan", "Add to order")}
            </button>
          </div>
          <Hint missing={maxQty <= 0 ? t("Stok habis", "Out of stock") : explain} blocked={maxQty <= 0 || attempted} />
        </>
      }
    >
      <SheetBody className="!pb-1.5">
        <div ref={options}>
          {hasSizeChoice(product) && (
            <ChoiceGroup label={t("Ukuran", "Size")} required answered={!!variant} attempted={attempted} hint={null}>
              <div role="radiogroup" aria-label={t("Ukuran", "Size")} className={`grid gap-2.5 ${product.variants.length === 3 ? "grid-cols-3" : "grid-cols-2"}`}>
                {product.variants.map((v) => (
                  <OptionButton
                    key={v.id}
                    role="radio"
                    on={sel.variantId === v.id}
                    disabled={sizeOut(v) && sel.variantId !== v.id}
                    out={sizeOut(v)}
                    invalid={attempted && !variant}
                    onPress={() => setSel((cur) => ({ ...cur, variantId: v.id }))}
                    label={v.name}
                    price={formatRupiah(v.sell_price)}
                  />
                ))}
              </div>
            </ChoiceGroup>
          )}

          {product.modifier_groups.map((g) => {
            const { required, min, max } = groupRule(g);
            const picked = sel.chosen[g.id] ?? [];
            const full = max !== null && g.selection === "multi" && picked.length >= max;
            const hint =
              g.selection === "multi"
                ? max !== null
                  ? min > 1
                    ? t(`pilih ${min}–${max}`, `pick ${min}–${max}`)
                    : t(`maks. ${max}`, `up to ${max}`)
                  : min > 1
                    ? t(`min. ${min}`, `at least ${min}`)
                    : t("boleh lebih dari satu", "multiple allowed")
                : null;
            return (
              <ChoiceGroup key={g.id} label={g.name} required={required} answered={picked.length >= min} attempted={attempted} hint={hint}>
                <div
                  role={g.selection === "single" ? "radiogroup" : "group"}
                  aria-label={g.name}
                  className={`grid gap-2.5 ${g.modifiers.length === 3 ? "grid-cols-3" : "grid-cols-2"}`}
                >
                  {g.modifiers.map((m) => {
                    const on = picked.includes(m.id);
                    const delta = Number(m.price_delta);
                    return (
                      <OptionButton
                        key={m.id}
                        role={g.selection === "single" ? "radio" : "checkbox"}
                        on={on}
                        disabled={!on && full}
                        invalid={attempted && picked.length < min}
                        onPress={() => setSel((cur) => toggleModifier(cur, g, m.id))}
                        label={m.name}
                        price={delta !== 0 ? `${delta > 0 ? "+" : "−"}${formatRupiah(Math.abs(delta))}` : null}
                      />
                    );
                  })}
                </div>
              </ChoiceGroup>
            );
          })}

          <div className={required || product.modifier_groups.length ? "mt-4" : ""}>
            <label htmlFor={noteId} className="mb-1.5 flex items-baseline justify-between">
              <span className="text-[17px] font-semibold">{t("Catatan bar/dapur", "Bar/kitchen note")}</span>
              <span className="ink-soft text-[15px] font-medium">{t("Opsional", "Optional")}</span>
            </label>
            <input
              id={noteId}
              value={sel.notes}
              maxLength={200}
              onChange={(e) => setSel((cur) => ({ ...cur, notes: e.target.value.slice(0, 200) }))}
              className="till-field"
              placeholder={notePlaceholder}
            />
            <div className="mt-2.5 flex flex-wrap gap-2">
              {quickNotes.map((phrase) => (
                <button
                  key={phrase}
                  type="button"
                  aria-pressed={sel.notes.split(",").some((p) => p.trim().toLowerCase() === phrase.toLowerCase())}
                  onClick={() => setSel((cur) => ({ ...cur, notes: toggleQuickNote(cur.notes, phrase) }))}
                  className="till-btn !px-3.5"
                >
                  {phrase}
                </button>
              ))}
            </div>
          </div>
        </div>
      </SheetBody>
    </Sheet>
  );
}

function ChoiceGroup({
  label,
  required,
  answered,
  attempted,
  hint,
  children,
}: {
  label: string;
  required: boolean;
  answered: boolean;
  attempted: boolean;
  hint: string | null;
  children: React.ReactNode;
}) {
  const { t } = useLang();
  const missing = required && !answered;
  const invalid = attempted && missing;
  return (
    <section data-missing={missing || undefined} aria-invalid={invalid || undefined} className="mt-4 first:mt-0">
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <h3 className="text-[17px] font-semibold" style={invalid ? { color: "var(--bad)" } : undefined}>
          {label}
        </h3>
        <span className={`text-[15px] font-semibold ${invalid ? "text-[color:var(--bad)]" : required && answered ? "text-[color:var(--good)]" : "ink-soft !font-medium"}`}>
          {required ? (answered ? t("Sudah dipilih", "Selected") : (hint ?? t("Wajib dipilih", "Required"))) : (hint ?? t("Opsional", "Optional"))}
        </span>
      </div>
      {children}
    </section>
  );
}

function OptionButton({
  role,
  on,
  disabled = false,
  out = false,
  invalid = false,
  onPress,
  label,
  price,
}: {
  role: "radio" | "checkbox";
  on: boolean;
  disabled?: boolean;
  out?: boolean;
  invalid?: boolean;
  onPress: () => void;
  label: string;
  price: string | null;
}) {
  const { t } = useLang();
  return (
    <button type="button" role={role} aria-checked={on} disabled={disabled} data-invalid={invalid || undefined} onClick={onPress} className="till-opt">
      <span className="min-w-0">
        <span className="block break-words text-[17px]">{label}</span>
        {price && <span className={`mt-0.5 block text-[15px] font-medium tabular-nums ${on ? "" : "ink-soft"}`}>{price}</span>}
      </span>
      {out && <span className="till-pill" data-tone="bad">{t("Habis", "Out")}</span>}
      {on && <Tick />}
    </button>
  );
}
