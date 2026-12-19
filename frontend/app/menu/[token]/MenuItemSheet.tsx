"use client";

import { useId, useRef, useState } from "react";
import { IconCheck, IconClose, IconPlus } from "@/components/icons";
import { Figure, shake } from "@/components/motion";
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
import { GuestSheet } from "./GuestSheet";
import { IconMinus, IconTrash } from "./menuIcons";

/** Guest-tailored product customization sheet (leaves shared ProductPicker
 *  untouched for the POS tablet). Reuses every pricing/validation rule from
 *  lib/choices.ts. */
export function MenuItemSheet({
  open,
  sessionKey,
  product,
  initial,
  editing = false,
  maxQty = 99,
  onSubmit,
  onRemove,
  onClose,
}: {
  open: boolean;
  sessionKey: string;
  product: Product;
  initial: Selection;
  editing?: boolean;
  maxQty?: number;
  onSubmit: (sel: Selection) => void;
  onRemove?: () => void;
  onClose: () => void;
}) {
  const { lang, t } = useLang();
  const [lastKey, setLastKey] = useState(sessionKey);
  const [sel, setSel] = useState<Selection>(initial);
  const [tried, setTried] = useState(false);
  const noteId = useId();
  const groupRefs = useRef<Record<string, HTMLElement | null>>({});

  // Reset synchronously when a fresh item/edit session opens (while staying
  // mounted during the 220ms exit transition so GuestSheet glides shut cleanly).
  if (open && sessionKey !== lastKey) {
    setLastKey(sessionKey);
    setSel(initial);
    setTried(false);
  }

  const variant = selectedVariant(product, sel);
  const mods = selectedModifiers(product, sel);
  const missing = missingChoices(product, sel, lang);
  const explain = missingMessage(missing, lang);
  const unit = unitPrice(product, sel);
  const cappedQty = Math.min(sel.qty, Math.max(1, maxQty));
  const ready = missing.length === 0 && maxQty > 0;
  const sized = hasSizeChoice(product);
  const minPrice = sized
    ? Math.min(...product.variants.map((v) => Number(v.sell_price)))
    : Number(product.sell_price);
  const base = Number(variant?.sell_price ?? minPrice);
  const total = unit * cappedQty;

  const paidMods = mods.filter((m) => Number(m.price_delta) !== 0);
  const showBreakdown = paidMods.length > 0 || cappedQty > 1;
  const missingCount = missing.length;

  function handleSubmit() {
    if (maxQty <= 0) return;
    if (!ready) {
      setTried(true);
      let firstKey: string | null = null;
      if (sized && !variant) firstKey = "__size__";
      else {
        const g = product.modifier_groups.find(
          (grp) => (sel.chosen[grp.id]?.length ?? 0) < groupRule(grp).min
        );
        if (g) firstKey = g.id;
      }
      const el = firstKey ? groupRefs.current[firstKey] : null;
      if (el) {
        const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "center" });
        shake(el);
      }
      return;
    }
    onSubmit({ ...sel, qty: cappedQty, notes: sel.notes.trim() });
  }

  const footer = (
    <>
      <div className="flex items-center justify-between gap-3">
        <div
          className="surface-inset flex h-12 shrink-0 items-center overflow-hidden rounded-full ring-1 ring-inset ring-[color:var(--border)]"
          role="group"
          aria-label={t("Jumlah", "Quantity")}
        >
          <button
            type="button"
            onClick={() =>
              setSel((cur) => ({ ...cur, qty: Math.max(1, Math.min(cur.qty, maxQty) - 1) }))
            }
            disabled={cappedQty <= 1}
            aria-label={t("Kurangi jumlah", "Decrease quantity")}
            className="menu-stepper-btn menu-press flex h-12 w-12 items-center justify-center rounded-full text-[color:var(--ink)] disabled:cursor-not-allowed disabled:opacity-30"
          >
            <span
              aria-hidden
              className="menu-stepper-disc flex h-10 w-10 items-center justify-center rounded-full"
            >
              <IconMinus className="h-4 w-4" />
            </span>
          </button>
          <span
            className="min-w-[2rem] text-center text-[16px] font-semibold tabular-nums text-[color:var(--ink)]"
            aria-live="polite"
          >
            {cappedQty}
          </span>
          <button
            type="button"
            onClick={() =>
              setSel((cur) => ({ ...cur, qty: Math.min(maxQty, Math.min(cur.qty, maxQty) + 1) }))
            }
            disabled={cappedQty >= maxQty}
            aria-label={t("Tambah jumlah", "Increase quantity")}
            className="menu-stepper-btn menu-press flex h-12 w-12 items-center justify-center rounded-full text-[color:var(--ink)] disabled:cursor-not-allowed disabled:opacity-30"
          >
            <span
              aria-hidden
              className="menu-stepper-disc flex h-10 w-10 items-center justify-center rounded-full"
            >
              <IconPlus className="h-4 w-4" />
            </span>
          </button>
        </div>

        <div className="min-w-0 flex-1 text-right" role="status" aria-live="polite">
          {maxQty > 0 && missingCount > 0 ? (
            <p
              className={`text-[13px] font-medium leading-snug ${
                tried ? "text-[color:var(--bad)]" : "ink-soft"
              }`}
            >
              {missingCount === 1
                ? t("1 pilihan wajib lagi", "1 choice left")
                : t(`${missingCount} pilihan wajib`, `${missingCount} required choices`)}
            </p>
          ) : showBreakdown ? (
            <p className="ink-soft text-[13px] leading-snug">
              <span className="tabular-nums">
                {variant || !sized ? formatRupiah(base) : formatRupiah(minPrice)}
              </span>
              {paidMods.map((m) => {
                const d = Number(m.price_delta);
                return ` ${d > 0 ? "+" : "−"} ${m.name}`;
              })}
              {cappedQty > 1 ? <span className="tabular-nums">{` · ×${cappedQty}`}</span> : ""}
            </p>
          ) : null}
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2">
        {editing && onRemove && (
          <button
            type="button"
            onClick={onRemove}
            className="btn-quiet menu-press min-h-[3.25rem] shrink-0 gap-1.5 px-4 text-[14px] font-semibold text-[color:var(--bad)]"
          >
            <IconTrash className="h-4 w-4" />
            <span>{t("Hapus", "Remove")}</span>
          </button>
        )}
        <button
          type="button"
          onClick={handleSubmit}
          disabled={maxQty <= 0}
          aria-disabled={!ready || undefined}
          className={`${
            ready && maxQty > 0 ? "btn-accent px-5 text-[15px]" : "menu-cta-pending px-4 text-[14px]"
          } menu-press flex min-h-[3.25rem] flex-1 items-center justify-between gap-2 py-3`}
        >
          <span className="min-w-0 text-left font-semibold leading-tight">
            {maxQty <= 0
              ? t("Stok habis", "Out of stock")
              : !ready && explain
                ? explain
                : editing
                  ? t("Simpan perubahan", "Save changes")
                  : t("Tambah ke pesanan", "Add to order")}
          </span>
          <span
            className={`shrink-0 font-semibold leading-tight ${
              ready && maxQty > 0 ? "" : "menu-cta-pending-meta"
            }`}
          >
            {sized && !variant ? `${t("dari", "from")} ` : ""}
            <span className="tabular-nums">
              <Figure value={total} quick />
            </span>
          </span>
        </button>
      </div>
    </>
  );

  return (
    <GuestSheet
      open={open}
      onClose={onClose}
      title={product.name}
      subtitle={
        <p className="ink-soft text-[14px]">
          {sized && !variant ? `${t("dari", "from")} ` : ""}
          <span className="tabular-nums">{formatRupiah(sized && !variant ? minPrice : base)}</span>
        </p>
      }
      footer={footer}
      zIndexClass="z-[55]"
      bodyClassName="pb-5"
    >
      {sized && (
        <ChoiceGroup
          refEl={(el) => {
            groupRefs.current.__size__ = el;
          }}
          label={t("Ukuran", "Size")}
          required
          answered={!!variant}
          emphasized={tried && !variant}
          hint={null}
        >
          <div
            role="radiogroup"
            aria-label={t("Ukuran", "Size")}
            className={`grid gap-2.5 ${
              product.variants.some((v) => v.name.length > 22) ? "grid-cols-1" : "grid-cols-2"
            }`}
          >
            {product.variants.map((v) => (
              <OptionButton
                key={v.id}
                role="radio"
                on={sel.variantId === v.id}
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
        const answered = picked.length >= Math.max(1, min);
        const full = max !== null && g.selection === "multi" && picked.length >= max;
        const hint =
          g.selection === "multi"
            ? max !== null
              ? min > 1
                ? t(`pilih ${min}–${max}`, `pick ${min}–${max}`)
                : t(`maks. ${max}`, `up to ${max}`)
              : min > 1
                ? t(`min. ${min}`, `at least ${min}`)
                : t("boleh lebih dari satu", "pick any")
            : null;
        const singleCol = g.modifiers.some((m) => m.name.length > 22);

        return (
          <ChoiceGroup
            key={g.id}
            refEl={(el) => {
              groupRefs.current[g.id] = el;
            }}
            label={g.name}
            required={required}
            answered={answered}
            emphasized={tried && required && !answered}
            hint={hint}
          >
            <div
              role={g.selection === "single" ? "radiogroup" : "group"}
              aria-label={g.name}
              className={`grid gap-2.5 ${singleCol ? "grid-cols-1" : "grid-cols-2"}`}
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
                    price={
                      delta !== 0
                        ? `${delta > 0 ? "+" : "−"}${formatRupiah(Math.abs(delta))}`
                        : null
                    }
                  />
                );
              })}
            </div>
          </ChoiceGroup>
        );
      })}

      <section className="mt-5">
        <div className="mb-2 flex items-baseline justify-between gap-2">
          <label htmlFor={noteId} className="text-[15px] font-semibold text-[color:var(--ink)]">
            {t("Catatan", "Notes")}
          </label>
          <span className="ink-faint text-[12.5px] tabular-nums">
            {sel.notes.length >= 140 ? `${sel.notes.length}/200` : t("opsional", "optional")}
          </span>
        </div>
        <div className="relative">
          <input
            id={noteId}
            value={sel.notes}
            maxLength={200}
            enterKeyHint="done"
            onChange={(e) => {
              const notes = e.target.value.slice(0, 200);
              setSel((cur) => ({ ...cur, notes }));
            }}
            className="field pr-11"
            placeholder={t("mis. es sedikit, tanpa gula", "e.g. less ice, no sugar")}
          />
          {sel.notes && (
            <button
              type="button"
              onClick={() => setSel((cur) => ({ ...cur, notes: "" }))}
              aria-label={t("Hapus catatan", "Clear note")}
              className="icon-btn absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 rounded-full"
            >
              <IconClose className="h-4 w-4" />
            </button>
          )}
        </div>
      </section>
    </GuestSheet>
  );
}

function ChoiceGroup({
  refEl,
  label,
  required,
  answered,
  emphasized,
  hint,
  children,
}: {
  refEl: (el: HTMLElement | null) => void;
  label: string;
  required: boolean;
  answered: boolean;
  emphasized: boolean;
  hint: string | null;
  children: React.ReactNode;
}) {
  const { t } = useLang();
  return (
    <section ref={refEl} className="mt-5 first:mt-1">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="text-[15px] font-semibold text-[color:var(--ink)]">{label}</h3>
        {required ? (
          answered ? (
            <span className="pill-quiet gap-1 !font-semibold !text-[color:var(--ink)]">
              <IconCheck className="h-3 w-3 shrink-0 text-[color:var(--ink)]" />
              {t("Terpilih", "Selected")}
            </span>
          ) : (
            <span className={emphasized ? "pill-bad" : "pill-warn"}>
              {hint ?? t("Wajib", "Required")}
            </span>
          )
        ) : (
          <span className="ink-faint text-[12.5px]">{hint ?? t("Opsional", "Optional")}</span>
        )}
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
}: {
  role: "radio" | "checkbox";
  on: boolean;
  disabled?: boolean;
  onPress: () => void;
  label: string;
  price: string | null;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={on}
      disabled={disabled}
      onClick={onPress}
      className={`menu-press flex ${
        price ? "min-h-[3.625rem]" : "min-h-[3.25rem]"
      } items-center gap-3 rounded-2xl px-3.5 py-2.5 text-left text-[15px] leading-snug disabled:cursor-not-allowed disabled:opacity-40 ${
        on ? "menu-option-on" : "menu-option-off"
      }`}
    >
      <span
        aria-hidden
        className={`flex h-5 w-5 shrink-0 items-center justify-center transition-colors ${
          role === "radio" ? "rounded-full" : "rounded-md"
        } ${
          on
            ? "bg-[color:var(--accent-fill)] text-[color:var(--on-accent)]"
            : "ring-[1.5px] ring-inset ring-[color:var(--hairline-strong)]"
        }`}
      >
        {on && <IconCheck className="h-3.5 w-3.5" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={`break-words text-[color:var(--ink)] ${on ? "font-semibold" : "font-medium"}`}>
          {label}
        </span>
        {price && (
          <span
            className={`mt-0.5 text-[13px] tabular-nums ${
              on ? "font-medium text-[color:var(--ink)]" : "ink-soft"
            }`}
          >
            {price}
          </span>
        )}
      </span>
    </button>
  );
}
