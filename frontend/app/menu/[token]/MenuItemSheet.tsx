"use client";

import { useEffect, useId, useRef, useState } from "react";
import { DishPhoto, dishLook } from "@/components/DishPhoto";
import { IconCheck, IconClose, IconPlus } from "@/components/icons";
import { Figure, shake } from "@/components/motion";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import {
  groupRule,
  hasSizeChoice,
  missingChoices,
  missingMessage,
  selectedVariant,
  toggleModifier,
  unitPrice,
  type Product,
  type Selection,
} from "@/lib/choices";
import { sizeOut } from "@/lib/still-there";
import { GuestSheet } from "./GuestSheet";
import { IconMinus, IconPencil, IconTrash } from "./menuIcons";
import { MenuBrand } from "./menuTypes";

/** Guest-tailored product customization sheet (leaves shared ProductPicker
 *  untouched for the POS tablet). Reuses every pricing/validation rule from
 *  lib/choices.ts. */
export function MenuItemSheet({
  open,
  sessionKey,
  product,
  initial,
  businessName,
  editing = false,
  maxQty = 99,
  onSubmit,
  promo = null,
  freeOut = null,
  promoPrice = null,
  promoOff,
  onRemove,
  onClose,
}: {
  open: boolean;
  sessionKey: string;
  product: Product;
  initial: Selection;
  businessName: string;
  editing?: boolean;
  maxQty?: number;
  /** The promo open on this dish, by name, and what it takes off a choice. */
  promo?: string | null;
  /** The free item a promo on it cannot give right now, said in words. */
  freeOut?: string | null;
  /** What the menu card asks for the cheapest one with its promo. */
  promoPrice?: number | null;
  promoOff?: (sel: Selection) => Promise<number>;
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
  // mounted during the exit transition so GuestSheet glides shut cleanly).
  if (open && sessionKey !== lastKey) {
    setLastKey(sessionKey);
    setSel(initial);
    setTried(false);
  }

  const picked = selectedVariant(product, sel);
  // Sold out while this sheet was open, or since it went in the bag: choose again.
  const gone = picked !== null && sizeOut(picked);
  const variant = gone ? null : picked;
  const missing = missingChoices(product, gone ? { ...sel, variantId: null } : sel, lang);
  const explain = missingMessage(missing, lang);
  const unit = unitPrice(product, sel);
  const cappedQty = Math.min(sel.qty, Math.max(1, maxQty));
  const ready = missing.length === 0 && maxQty > 0;
  const sized = hasSizeChoice(product);
  // Until a size is picked the price is a "from", counted from the cheapest one.
  const minPrice = sized
    ? Math.min(...product.variants.map((v) => Number(v.sell_price)))
    : Number(product.sell_price);
  const from = sized && !variant;
  const each = from ? minPrice + (unit - Number(product.sell_price)) : unit;

  // Only the server works a promo out. While a choice is still missing the
  // page says what the menu card said: the cheapest one with its promo.
  const offKey = open && promo && ready ? JSON.stringify([product.id, sel.variantId, sel.chosen, cappedQty]) : null;
  const [off, setOff] = useState<{ key: string; amount: number } | null>(null);
  useEffect(() => {
    if (!offKey || !promoOff) return;
    let gone = false;
    const h = window.setTimeout(() => {
      promoOff({ ...sel, qty: cappedQty })
        .then((amount) => !gone && setOff({ key: offKey, amount }))
        .catch(() => undefined);
    }, 120);
    return () => {
      gone = true;
      window.clearTimeout(h);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offKey]);
  const asOnCard = from && cappedQty === 1 && promoPrice !== null && each === Number(product.sell_price);
  const saved = off && off.key === offKey ? off.amount : asOnCard ? each - promoPrice : 0;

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

  // The fewer choices there are, the more room the food gets.
  const groups = (sized ? 1 : 0) + product.modifier_groups.length;
  const room =
    groups === 0
      ? "clamp(210px, 50dvh, 454px)"
      : groups === 1
        ? "clamp(200px, 40dvh, 344px)"
        : "clamp(160px, 52dvh - 173px, 254px)";
  // A drawing says less than a photo, so it gets less of the page.
  const heroHeight = dishLook(product.name).photo ? room : `min(200px, ${room})`;

  // Name and price share a line only when both fit whatever is picked, so
  // choosing a size never moves the choices below it.
  const widest = `${sized ? "dari " : ""}${formatRupiah(Math.max(each, ...product.variants.map((v) => Number(v.sell_price))))}`;
  const stacked = product.name.length + widest.length * 0.7 > 23;

  const footer = (
    <>
      <div className="flex items-center justify-between gap-3 pb-4">
        <div className="gm-step gm-step-lg" role="group" aria-label={t("Jumlah", "Quantity")}>
          <button
            type="button"
            onClick={() => setSel((cur) => ({ ...cur, qty: Math.max(1, Math.min(cur.qty, maxQty) - 1) }))}
            disabled={cappedQty <= 1}
            aria-label={t("Kurangi jumlah", "Decrease quantity")}
            className="gm-press"
          >
            <IconMinus className="h-6 w-6" />
          </button>
          <span aria-live="polite">
            <span key={cappedQty} className="gm-tick">
              {cappedQty}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setSel((cur) => ({ ...cur, qty: Math.min(maxQty, Math.min(cur.qty, maxQty) + 1) }))}
            disabled={cappedQty >= maxQty}
            aria-label={t("Tambah jumlah", "Increase quantity")}
            className="gm-press"
          >
            <IconPlus className="h-6 w-6" />
          </button>
        </div>
        <div className="min-w-0 text-right" role="status" aria-live="polite">
          <p className="text-[15px] font-[550] leading-[19px] text-[#555860]">
            {from ? `${t("dari", "from")} ` : ""}
            {formatRupiah(each)} × {cappedQty}
            {saved > 0 && <span className="text-[color:var(--good)]"> − {formatRupiah(saved)}</span>}
          </p>
          <p className="gm-sum">
            <Figure value={each * cappedQty - saved} quick />
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2.5">
        {editing && onRemove && (
          <button
            type="button"
            onClick={onRemove}
            className="gm-press flex min-h-[52px] shrink-0 items-center gap-1.5 rounded-full bg-[#eef0f3] px-[18px] text-[16px] font-[660] text-[color:var(--bad)]"
          >
            <IconTrash className="h-5 w-5" />
            <span>{t("Hapus", "Remove")}</span>
          </button>
        )}
        <button
          type="button"
          onClick={handleSubmit}
          disabled={maxQty <= 0}
          aria-disabled={!ready || undefined}
          data-wait={!ready}
          className="gm-cta gm-press"
        >
          <span key={ready ? "go" : (explain ?? "")} className="gm-swap">
            {maxQty <= 0
              ? t("Stok habis", "Out of stock")
              : !ready && explain
                ? explain
                : editing
                  ? t("Simpan perubahan", "Save changes")
                  : t("Tambah ke pesanan", "Add to order")}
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
      footer={footer}
      raised
      zIndexClass="z-[55]"
      hero={
        <>
          <DishPhoto key={sessionKey} name={product.name} stage="hero" size={320} eager className="w-full" style={{ height: heroHeight }} />
          <span className="absolute left-[18px] top-[17px] max-w-[60%]">
            <MenuBrand name={businessName} compact logoWidth="!w-[117px] max-[379px]:!w-[100px]" />
          </span>
        </>
      }
    >
      <div className="px-5 pb-6 pt-[22px]">
        <div className={stacked ? "space-y-1" : "flex items-baseline justify-between gap-4"}>
          <p
            className={`min-w-0 text-balance font-[720] tracking-[-0.03em] ${
              product.name.length < 13
                ? "text-[33px] leading-[36px] max-[379px]:text-[27px] max-[379px]:leading-[32px]"
                : "text-[27px] leading-[30px]"
            }`}
            aria-hidden
          >
            {product.name}
          </p>
          <p className="shrink-0 text-[21px] font-[650] tracking-[-0.02em] max-[379px]:text-[18px]">
            {from ? `${t("dari", "from")} ` : ""}
            {formatRupiah(each)}
          </p>
        </div>
        {promo && <p className="mt-1.5 text-[15px] font-[620] leading-[20px] text-[color:var(--good)]">Promo · {promo}</p>}
        {freeOut && <p className="mt-1.5 text-[15px] font-[620] leading-[20px] text-[color:var(--warn)]">{freeOut}</p>}

        {sized && (
          <ChoiceGroup
            refEl={(el) => {
              groupRefs.current.__size__ = el;
            }}
            label={t("Ukuran", "Size")}
            required
            emphasized={tried && !variant}
            hint={null}
          >
            <div
              role="radiogroup"
              aria-label={t("Ukuran", "Size")}
              className={`grid gap-3 ${
                product.variants.some((v) => v.name.length > 22) ? "grid-cols-1" : "grid-cols-2"
              }`}
            >
              {product.variants.map((v) => (
                <OptionButton
                  key={v.id}
                  role="radio"
                  on={sel.variantId === v.id && !sizeOut(v)}
                  disabled={sizeOut(v)}
                  onPress={() => setSel((cur) => ({ ...cur, variantId: v.id }))}
                  label={v.name}
                  price={sizeOut(v) ? t("Habis", "Sold out") : formatRupiah(v.sell_price)}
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
              emphasized={tried && required && !answered}
              hint={hint}
            >
              <div
                role={g.selection === "single" ? "radiogroup" : "group"}
                aria-label={g.name}
                className={`grid gap-3 ${singleCol ? "grid-cols-1" : "grid-cols-2"}`}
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
                      price={delta !== 0 ? `${delta > 0 ? "+" : "−"} ${formatRupiah(Math.abs(delta))}` : null}
                    />
                  );
                })}
              </div>
            </ChoiceGroup>
          );
        })}

        <section className="mt-[26px]">
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <label htmlFor={noteId} className="gm-label">
              {t("Catatan", "Notes")}
            </label>
            <span className="gm-aside">
              {sel.notes.length >= 140 ? `${sel.notes.length}/200` : t("Opsional", "Optional")}
            </span>
          </div>
          <div className="relative">
            <input
              id={noteId}
              value={sel.notes}
              maxLength={200}
              enterKeyHint="done"
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              onChange={(e) => {
                const notes = e.target.value.slice(0, 200);
                setSel((cur) => ({ ...cur, notes }));
              }}
              className="gm-note"
              placeholder={t("mis. es sedikit, tanpa gula", "e.g. less ice, no sugar")}
            />
            {sel.notes ? (
              <button
                type="button"
                onClick={() => setSel((cur) => ({ ...cur, notes: "" }))}
                aria-label={t("Hapus catatan", "Clear note")}
                className="absolute right-0.5 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full"
              >
                <IconClose className="h-[18px] w-[18px]" />
              </button>
            ) : (
              <span className="pointer-events-none absolute right-[15px] top-1/2 -translate-y-1/2 text-[#555860]">
                <IconPencil className="h-5 w-5" />
              </span>
            )}
          </div>
        </section>
      </div>
    </GuestSheet>
  );
}

function ChoiceGroup({
  refEl,
  label,
  required,
  emphasized,
  hint,
  children,
}: {
  refEl: (el: HTMLElement | null) => void;
  label: string;
  required: boolean;
  emphasized: boolean;
  hint: string | null;
  children: React.ReactNode;
}) {
  const { t } = useLang();
  return (
    <section ref={refEl} className="mt-[26px]">
      <div className="mb-2.5 flex items-baseline justify-between gap-3">
        <h3 className="gm-label">{label}</h3>
        <span className={`gm-aside ${emphasized ? "!font-[680] !text-[color:var(--bad)]" : ""}`}>
          {required ? t("Wajib", "Required") : t("Opsional", "Optional")}
          {hint ? ` · ${hint}` : ""}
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
      data-priced={price !== null}
      className="gm-option gm-press"
    >
      <span className="break-words">{label}</span>
      {price && <small>{price}</small>}
      <span aria-hidden>
        <IconCheck className="h-3.5 w-3.5" />
      </span>
    </button>
  );
}
