import type { Lang } from "@/lib/i18n";

export type ItemNoteKind = "drink" | "bakery" | "food" | "general";

const DRINK_RE =
  /\b(kopi|non[- ]?kopi|coffee|non[- ]?coffee|minuman|drinks?|beverages?|tea|teh|juice|jus|matcha|smoothies?|soda|latte|espresso|americano|cappuccino|mocha|macchiato|chocolate drink|cokelat|milk|susu|arabica|robusta|frappe|boba|shake|thai tea)\b/i;

const BAKERY_RE =
  /\b(dessert|desserts|pastr(y|ies)|bakery|cake|kue|roti|bread|toast|croissant|muffin|donut|donat|brownie|cookie|pisang|banana|waffle|pancake|sweet|manis|camilan|snacks?|tart|pie)\b/i;

const FOOD_RE =
  /\b(makanan|food|mains?|meals?|rice|nasi|noodles?|mie|pasta|sandwich|burger|salad|breakfast|brunch|appetizer|sides?|soup|sup|ayam|chicken|beef|sapi|goreng|bakar|fries|kentang)\b/i;

const DRINK_MOD_RE = /\b(suhu|temp|temperature|ice|es|sugar|gula|sweetness|milk|susu|shot|espresso)\b/i;
const FOOD_MOD_RE = /\b(pedas|spicy|spice|sambal|sauce|saus|level)\b/i;

/** Classify a menu item so quick-note chips stay relevant (no "Not spicy" on an
 *  Americano) and match identically across the options sheet and line-note sheet. */
export function itemNoteKind(item?: {
  name?: string | null;
  menu_category?: string | null;
  modifier_groups?: { name: string }[];
}): ItemNoteKind {
  if (!item) return "general";
  const cat = (item.menu_category ?? "").trim();
  if (cat) {
    if (DRINK_RE.test(cat)) return "drink";
    if (BAKERY_RE.test(cat)) return "bakery";
    if (FOOD_RE.test(cat)) return "food";
  }
  const mods = (item.modifier_groups ?? []).map((g) => g.name).join(" ");
  if (mods) {
    if (DRINK_MOD_RE.test(mods)) return "drink";
    if (FOOD_MOD_RE.test(mods)) return "food";
  }
  const name = (item.name ?? "").trim();
  if (name) {
    if (DRINK_RE.test(name)) return "drink";
    if (FOOD_RE.test(name)) return "food";
    if (BAKERY_RE.test(name)) return "bakery";
  }
  return "general";
}

const NOTES: Record<ItemNoteKind, { id: string[]; en: string[]; placeholderId: string; placeholderEn: string }> = {
  drink: {
    id: ["Es sedikit", "Tanpa es", "Pisah es", "Gula sedikit", "Tanpa gula"],
    en: ["Less ice", "No ice", "Ice separate", "Less sugar", "No sugar"],
    placeholderId: "mis. es sedikit, tanpa gula",
    placeholderEn: "e.g. less ice, no sugar",
  },
  bakery: {
    id: ["Hangatkan", "Potong dua", "Tanpa topping", "Tidak terlalu manis", "Bungkus pisah"],
    en: ["Warm up", "Cut in half", "No topping", "Less sweet", "Pack separately"],
    placeholderId: "mis. hangatkan, potong dua",
    placeholderEn: "e.g. warm up, cut in half",
  },
  food: {
    id: ["Tidak pedas", "Pedas sedikit", "Saus pisah", "Hangatkan", "Bungkus pisah"],
    en: ["Not spicy", "Mild spice", "Sauce on side", "Warm up", "Pack separately"],
    placeholderId: "mis. tidak pedas, saus pisah",
    placeholderEn: "e.g. not spicy, sauce on side",
  },
  general: {
    id: ["Es sedikit", "Tanpa gula", "Tidak pedas", "Hangatkan", "Bungkus pisah"],
    en: ["Less ice", "No sugar", "Not spicy", "Warm up", "Pack separately"],
    placeholderId: "mis. es sedikit, tanpa gula",
    placeholderEn: "e.g. less ice, no sugar",
  },
};

export function quickNotesFor(kind: ItemNoteKind, lang: Lang): { chips: string[]; placeholder: string } {
  const entry = NOTES[kind];
  return lang === "en"
    ? { chips: entry.en, placeholder: entry.placeholderEn }
    : { chips: entry.id, placeholder: entry.placeholderId };
}

export function toggleQuickNote(current: string, phrase: string): string {
  const parts = current
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const exists = parts.some((p) => p.toLowerCase() === phrase.toLowerCase());
  const next = exists ? parts.filter((p) => p.toLowerCase() !== phrase.toLowerCase()) : [...parts, phrase];
  return next.join(", ").slice(0, 200);
}
