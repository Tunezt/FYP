"use client";

import { useEffect, useId, useRef, useState } from "react";
import { IconCheck, IconClose } from "@/components/icons";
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

import { itemNoteKind, quickNotesFor, toggleQuickNote } from "@/components/pos/posNotes";

/** Till-only product options sheet (leaves shared ProductPicker.tsx untouched
 *  for the guest QR menu in U1). Uses the exact same @/lib/choices rules,
 *  tuned for landscape tablet speed: 3-column grids for 3-option groups (no
 *  orphaned row), category-aware 1-tap quick-note chips, 44–48px tactile
 *  targets, and compact header/footer so the note input never clips at 1024x768. */
export function PosProductPicker({
  product,
  category,
  initial,
  editing = false,
  maxQty = 99,
  meta,
  onSubmit,
  onRemove,
  onClose,
}: {
  product: Product;
  category?: string | null;
  initial: Selection;
  editing?: boolean;
  maxQty?: number;
  meta?: string;
  onSubmit: (sel: Selection) => void;
  onRemove?: () => void;
  onClose: () => void;
}) {
  const { lang, t } = useLang();
  const [sel, setSel] = useState<Selection>(initial);
  const [attempted, setAttempted] = useState(false);
  const options = useRef<HTMLDivElement>(null);
  const titleId = useId();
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
  const cappedQty = Math.min(sel.qty, Math.max(1, maxQty));
  const ready = missing.length === 0 && maxQty > 0;
  const base = Number(variant?.sell_price ?? product.sell_price);
  const noteKind = itemNoteKind({ name: product.name, menu_category: category, modifier_groups: product.modifier_groups });
  const { chips: quickNotes, placeholder: notePlaceholder } = quickNotesFor(noteKind, lang);

  return (
    <div className="sheet-scrim z-[55]" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="sheet-panel sm:max-w-[36rem]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="hairline-b flex items-start justify-between gap-4 px-6 pb-3.5 pt-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[22px] font-semibold leading-tight tracking-[-0.02em]">
              {product.name}
            </h2>
            <p className="ink-soft mt-0.5 text-sm tabular-nums">
              {hasSizeChoice(product) && !variant
                ? `${t("dari", "from")} ${formatRupiah(Math.min(...product.variants.map((v) => Number(v.sell_price))))}`
                : formatRupiah(base)}
              {meta ? ` · ${meta}` : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("Tutup", "Close")}
            className="icon-btn ink-soft -mr-1.5 h-11 w-11 shrink-0 rounded-full"
          >
            <IconClose className="h-5 w-5" />
          </button>
        </div>

        <div ref={options} className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {hasSizeChoice(product) && (
            <ChoiceGroup label={t("Ukuran", "Size")} required answered={!!variant} attempted={attempted} hint={null}>
              <div
                role="radiogroup"
                aria-label={t("Ukuran", "Size")}
                className={`grid gap-2 ${product.variants.length === 3 ? "grid-cols-3" : "grid-cols-2"}`}
              >
                {product.variants.map((v) => (
                  <OptionButton
                    key={v.id}
                    role="radio"
                    on={sel.variantId === v.id}
                    onPress={() => setSel((cur) => ({ ...cur, variantId: v.id }))}
                    label={v.name}
                    price={formatRupiah(v.sell_price)}
                    compact={product.variants.length === 3}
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
            const isThree = g.modifiers.length === 3;
            return (
              <ChoiceGroup key={g.id} label={g.name} required={required} answered={picked.length >= min} attempted={attempted} hint={hint}>
                <div
                  role={g.selection === "single" ? "radiogroup" : "group"}
                  aria-label={g.name}
                  className={`grid gap-2 ${isThree ? "grid-cols-3" : "grid-cols-2"}`}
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
                        onPress={() => setSel((cur) => toggleModifier(cur, g, m.id))}
                        label={m.name}
                        price={delta !== 0 ? `${delta > 0 ? "+" : "−"}${formatRupiah(Math.abs(delta))}` : null}
                        compact={isThree}
                      />
                    );
                  })}
                </div>
              </ChoiceGroup>
            );
          })}

          <div className="mt-4">
            <label htmlFor={noteId} className="flex items-baseline justify-between">
              <span className="text-[14px] font-semibold">{t("Catatan bar/dapur", "Bar/kitchen note")}</span>
              <span className="ink-soft text-[12px]">{t("opsional", "optional")}</span>
            </label>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {quickNotes.map((phrase) => {
                const active = sel.notes
                  .split(",")
                  .some((p) => p.trim().toLowerCase() === phrase.toLowerCase());
                return (
                  <button
                    key={phrase}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSel((cur) => ({ ...cur, notes: toggleQuickNote(cur.notes, phrase) }))}
                    className="choice-chip min-h-[2.75rem] px-3 text-[13px]"
                  >
                    {phrase}
                  </button>
                );
              })}
            </div>
            <input
              id={noteId}
              value={sel.notes}
              maxLength={200}
              onChange={(e) => setSel((cur) => ({ ...cur, notes: e.target.value.slice(0, 200) }))}
              className="field mt-2 h-11 select-text text-sm"
              placeholder={notePlaceholder}
            />
          </div>
        </div>

        <div className="hairline-t px-6 pb-5 pt-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="surface-inset flex items-center gap-1 rounded-2xl p-1" role="group" aria-label={t("Jumlah", "Quantity")}>
              <button
                type="button"
                onClick={() => setSel((cur) => ({ ...cur, qty: Math.max(1, Math.min(cur.qty, maxQty) - 1) }))}
                disabled={cappedQty <= 1}
                aria-label={t("Kurangi jumlah", "Decrease quantity")}
                className="h-12 w-12 rounded-xl text-2xl font-medium transition-colors hover:bg-[color:var(--surface)] active:bg-[color:var(--row-press)] disabled:opacity-30"
              >
                −
              </button>
              <span className="w-10 text-center text-lg font-semibold tabular-nums" aria-live="polite">
                {cappedQty}
              </span>
              <button
                type="button"
                onClick={() => setSel((cur) => ({ ...cur, qty: Math.min(maxQty, Math.min(cur.qty, maxQty) + 1) }))}
                disabled={cappedQty >= maxQty}
                aria-label={t("Tambah jumlah", "Increase quantity")}
                className="h-12 w-12 rounded-xl text-2xl font-medium transition-colors hover:bg-[color:var(--surface)] active:bg-[color:var(--row-press)] disabled:opacity-30"
              >
                +
              </button>
            </div>
            <div className="min-w-0 text-right">
              <p className="ink-soft truncate text-xs tabular-nums">
                {variant || !hasSizeChoice(product) ? formatRupiah(base) : t("pilih ukuran", "select size")}
                {mods
                  .filter((m) => Number(m.price_delta) !== 0)
                  .map((m) => ` + ${formatRupiah(m.price_delta)}`)
                  .join("")}
                {cappedQty > 1 ? ` × ${cappedQty}` : ""}
              </p>
              <p className="text-[26px] font-semibold leading-tight tabular-nums tracking-[-0.02em]">
                {formatRupiah(unit * cappedQty)}
              </p>
            </div>
          </div>

          <div className="mt-3 flex items-center gap-2.5">
            {editing && onRemove && (
              <button type="button" onClick={onRemove} className="btn-quiet min-h-[3.25rem] px-4 text-[15px] text-[color:var(--bad)]">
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
              className="btn-accent min-h-[3.25rem] flex-1 text-base"
            >
              {editing ? t("Simpan perubahan", "Save changes") : t("Tambah ke pesanan", "Add to order")}
            </button>
          </div>
          <p
            className="mt-2 min-h-[1.125rem] text-center text-[13px] font-medium"
            style={{ color: maxQty <= 0 || (attempted && explain) ? "var(--bad)" : explain ? "var(--warn)" : "var(--ink-soft)" }}
            aria-live="polite"
          >
            {maxQty <= 0 ? t("Stok habis", "Out of stock") : explain ?? ""}
          </p>
        </div>
      </div>
    </div>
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
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="text-[14.5px] font-semibold" style={invalid ? { color: "var(--bad)" } : undefined}>{label}</h3>
        <span className="flex items-center gap-1.5 text-[12px] font-medium">
          {required ? (
            answered ? (
              <span className="pill-good inline-flex items-center gap-1">
                <IconCheck className="h-3 w-3" /> {t("Terpilih", "Selected")}
              </span>
            ) : (
              <span className={invalid ? "pill-bad" : "pill-warn"}>{hint ?? t("Wajib pilih", "Required")}</span>
            )
          ) : (
            <span className="ink-soft">{hint ?? t("Opsional", "Optional")}</span>
          )}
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
  onPress,
  label,
  price,
  compact = false,
}: {
  role: "radio" | "checkbox";
  on: boolean;
  disabled?: boolean;
  onPress: () => void;
  label: string;
  price: string | null;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={on}
      disabled={disabled}
      onClick={onPress}
      className={`flex min-h-[3.25rem] items-center gap-2.5 rounded-2xl text-left text-[14.5px] font-medium leading-snug transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        compact ? "flex-col items-start justify-center px-3 py-2.5" : "px-3.5 py-2.5"
      } ${on ? "toggle-on" : "toggle-off"}`}
    >
      {compact ? (
        <>
          <span className="flex w-full items-center justify-between gap-1.5">
            <span className="break-words font-semibold">{label}</span>
            <span
              aria-hidden
              className={`flex h-4 w-4 shrink-0 items-center justify-center ${role === "radio" ? "rounded-full" : "rounded-[4px]"}`}
              style={{
                boxShadow: on ? "none" : "inset 0 0 0 1.5px var(--hairline-strong)",
                background: on ? "var(--accent-fill)" : "transparent",
                color: "var(--on-accent)",
              }}
            >
              {on && <IconCheck className="h-3 w-3" />}
            </span>
          </span>
          {price && <span className={`text-[13px] tabular-nums ${on ? "" : "ink-soft"}`}>{price}</span>}
        </>
      ) : (
        <>
          <span
            aria-hidden
            className={`flex h-5 w-5 shrink-0 items-center justify-center ${role === "radio" ? "rounded-full" : "rounded-md"}`}
            style={{
              boxShadow: on ? "none" : "inset 0 0 0 1.5px var(--hairline-strong)",
              background: on ? "var(--accent-fill)" : "transparent",
              color: "var(--on-accent)",
            }}
          >
            {on && <IconCheck className="h-3.5 w-3.5" />}
          </span>
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-2">
            <span className="break-words">{label}</span>
            {price && <span className={`text-[13.5px] font-semibold tabular-nums ${on ? "" : "ink-soft"}`}>{price}</span>}
          </span>
        </>
      )}
    </button>
  );
}
