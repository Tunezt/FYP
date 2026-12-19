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
  const compactSizes = sized && product.variants.length <= 3;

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
          className="surface-inset flex h-12 shrink-0 items-center rounded-full ring-1 ring-inset ring-[color:var(--border)]"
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
            className="menu-press flex h-12 w-12 items-center justify-center rounded-full text-[color:var(--ink)] hover:bg-[color:var(--surface)] disabled:opacity-30"
          >
            <IconMinus className="h-4 w-4" />
          </button>
          <span
            className="min-w-[2.25rem] text-center text-[16px] font-semibold tabular-nums text-[color:var(--ink)]"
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
            className="menu-press flex h-12 w-12 items-center justify-center rounded-full text-[color:var(--ink)] hover:bg-[color:var(--surface)] disabled:opacity-30"
          >
            <IconPlus className="h-4 w-4" />
          </button>
        </div>

        <div className="min-w-0 flex-1 text-right" role="status" aria-live="polite">
          {/* What still blocks the add sits beside the stepper, in the thumb's path. */}
          {maxQty > 0 && explain ? (
            <p
              className={`text-[13px] font-medium leading-snug ${tried ? "text-[color:var(--bad)]" : ""}`}
              style={tried ? undefined : { color: "var(--warn)" }}
            >
              {explain}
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
          className={`btn-accent menu-press flex min-h-[3.25rem] flex-1 items-center justify-between gap-3 px-5 text-[15px] ${
            !ready && maxQty > 0 ? "!opacity-50" : ""
          }`}
        >
          <span className="font-semibold">
            {editing
              ? t("Simpan perubahan", "Save changes")
              : t("Tambah ke pesanan", "Add to order")}
          </span>
          <span className="shrink-0 font-semibold">
            {sized && !variant ? `${t("dari", "from")} ` : ""}
            <span className="tabular-nums">
              <Figure value={total} quick />
            </span>
          </span>
        </button>
      </div>

      {maxQty <= 0 && (
        <p className="mt-2 text-center text-[13px] font-medium" style={{ color: "var(--bad)" }} role="status">
          {t("Stok habis", "Out of stock")}
        </p>
      )}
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
            className={`grid gap-2 ${
              compactSizes && product.variants.length === 3 ? "grid-cols-3" : "grid-cols-2"
            }`}
          >
            {product.variants.map((v) => {
              const on = sel.variantId === v.id;
              if (compactSizes) {
                return (
                  <button
                    key={v.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => setSel((cur) => ({ ...cur, variantId: v.id }))}
                    className={`menu-press relative flex min-h-[4.75rem] flex-col items-center justify-center gap-0.5 rounded-2xl px-2.5 py-3 text-center ${
                      on ? "toggle-on" : "toggle-off"
                    }`}
                  >
                    <span
                      aria-hidden
                      className={`absolute right-2.5 top-2.5 flex h-[18px] w-[18px] items-center justify-center rounded-full transition-colors ${
                        on
                          ? "bg-[color:var(--accent-fill)] text-[color:var(--on-accent)]"
                          : "ring-[1.5px] ring-inset ring-[color:var(--hairline-strong)]"
                      }`}
                    >
                      {on && <IconCheck className="h-3 w-3" />}
                    </span>
                    <span className="mt-1 break-words text-[15px] font-semibold leading-tight text-[color:var(--ink)]">
                      {v.name}
                    </span>
                    <span
                      className={`text-[13px] tabular-nums ${
                        on ? "font-medium text-[color:var(--ink)]" : "ink-soft"
                      }`}
                    >
                      {formatRupiah(v.sell_price)}
                    </span>
                  </button>
                );
              }
              return (
                <OptionButton
                  key={v.id}
                  role="radio"
                  on={on}
                  onPress={() => setSel((cur) => ({ ...cur, variantId: v.id }))}
                  label={v.name}
                  price={formatRupiah(v.sell_price)}
                />
              );
            })}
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
        const threeUp =
          g.modifiers.length === 3 &&
          g.modifiers.every((m) => m.name.length <= 15 && Number(m.price_delta) === 0);
        const singleCol = g.modifiers.some((m) => m.name.length > 26);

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
              className={`grid gap-2 ${
                threeUp ? "grid-cols-3" : singleCol ? "grid-cols-1" : "grid-cols-2"
              }`}
            >
              {g.modifiers.map((m) => {
                const on = picked.includes(m.id);
                const delta = Number(m.price_delta);
                if (threeUp) {
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role={g.selection === "single" ? "radio" : "checkbox"}
                      aria-checked={on}
                      disabled={!on && full}
                      onClick={() => setSel((cur) => toggleModifier(cur, g, m.id))}
                      className={`menu-press flex min-h-[3.1rem] items-center justify-center gap-1.5 rounded-2xl px-2 py-2.5 text-center text-[13.5px] leading-tight disabled:cursor-not-allowed disabled:opacity-40 ${
                        on
                          ? "toggle-on font-semibold text-[color:var(--ink)]"
                          : "toggle-off font-medium"
                      }`}
                    >
                      {on && (
                        <span
                          aria-hidden
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[color:var(--accent-fill)] text-[color:var(--on-accent)]"
                        >
                          <IconCheck className="h-2.5 w-2.5" />
                        </span>
                      )}
                      <span className="break-words">{m.name}</span>
                    </button>
                  );
                }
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
      className={`menu-press flex min-h-[3.25rem] items-center gap-2.5 rounded-2xl px-3.5 py-2.5 text-left text-[14.5px] font-medium leading-snug disabled:cursor-not-allowed disabled:opacity-40 ${
        on ? "toggle-on" : "toggle-off"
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
        <span className="break-words text-[color:var(--ink)]">{label}</span>
        {price && (
          <span className={`text-[12.5px] tabular-nums ${on ? "text-[color:var(--ink)]" : "ink-soft"}`}>
            {price}
          </span>
        )}
      </span>
    </button>
  );
}
