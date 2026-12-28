import type { Lang } from "@/lib/i18n";

/** Reading and showing numbers that may carry a decimal part.
 *
 *  A form keeps such a number as plain text the server understands: "9.5",
 *  "145666.67", or "" when empty. The screen shows it the way the app's
 *  language writes it. Text whose meaning is not certain is kept as it was
 *  typed behind a "?", so `Number()` of it is NaN and it can never be saved
 *  as a number nobody meant.
 *
 *  Tests: node --test lib/decimal.test.mjs */

/** quantity (and percent): a dot and a comma both mean "decimal", only one fits.
 *  price: grouped by thousands, so each of the two has its own meaning. */
export type DecimalKind = "quantity" | "price";

export type DecimalTrouble = "unclear" | "places" | "size";

/** What the columns hold: numeric(12,3) and numeric(12,2). */
export const DECIMAL_PLACES: Record<DecimalKind, number> = { quantity: 3, price: 2 };
const WHOLE_DIGITS: Record<DecimalKind, number> = { quantity: 9, price: 10 };

const decimalMark = (lang: Lang) => (lang === "en" ? "." : ",");
const groupMark = (lang: Lang) => (lang === "en" ? "," : ".");

export const isUnclear = (value: string) => value.startsWith("?");

/** "09" is 9, but "0.5" keeps its zero. */
const trimZeros = (s: string) => s.replace(/^(-?)0+(?=\d)/, "$1");

const places = (value: string) => (value.split(".")[1] ?? "").length;
const wholeDigits = (value: string) => value.split(".")[0].replace("-", "").length;

/** A whole piece of text, pasted or filled in at once. It is either certain
 *  or it is refused; nothing is guessed. */
export function readDecimal(
  text: string,
  kind: DecimalKind,
  lang: Lang,
  max: number = DECIMAL_PLACES[kind]
): { value: string; trouble: null } | { value: null; trouble: DecimalTrouble } {
  const s = text
    .trim()
    .replace(/^rp\.?\s*/i, "")
    .replace(/\s*%$/, "")
    .replace("\u2212", "-");
  if (s === "") return { value: "", trouble: null };

  let plain: string;
  if (kind === "quantity") {
    if (!/^-?\d*[.,]?\d*$/.test(s)) return { value: null, trouble: "unclear" };
    plain = s.replace(",", ".");
  } else {
    const shape =
      lang === "en" ? /^-?(\d+|\d{1,3}(,\d{3})+)?(\.\d*)?$/ : /^-?(\d+|\d{1,3}(\.\d{3})+)?(,\d*)?$/;
    if (!shape.test(s)) return { value: null, trouble: "unclear" };
    // "12,500" in an Indonesian box is 12.500 written the English way, not Rp 12,50.
    const [whole, tail = ""] = s.split(decimalMark(lang));
    if (/^-?[1-9]\d{0,2}$/.test(whole) && tail.length === 3) return { value: null, trouble: "unclear" };
    plain = s.split(groupMark(lang)).join("").replace(decimalMark(lang), ".");
  }
  if (!/\d/.test(plain)) return { value: null, trouble: "unclear" };
  while (places(plain) > max && plain.endsWith("0")) plain = plain.slice(0, -1);
  plain = trimZeros(plain);
  if (places(plain) > max) return { value: null, trouble: "places" };
  if (wholeDigits(plain) > WHOLE_DIGITS[kind]) return { value: null, trouble: "size" };
  return { value: plain, trouble: null };
}

/** Whole rupiah from a pasted text, whichever way it groups its thousands:
 *  "Rp 12.500,00", "12,500.00" and "12 500" are all 12500. Null when unclear. */
export function readRupiah(text: string): number | null {
  const s = text.trim().replace(/^(rp|idr)\.?\s*/i, "").replace(/[.,]-+$/, "").replace(/(\d)[\s\u00a0](?=\d{3}(\D|$))/g, "$1");
  const plain = /^\d+([.,]\d{1,2})?$/.test(s)
    ? s.replace(",", ".")
    : /^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s)
      ? s.replace(/\./g, "").replace(",", ".")
      : /^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)
        ? s.replace(/,/g, "")
        : null;
  return plain === null ? null : Math.round(Number(plain));
}

/** A text pasted into a rupiah box: its digits, or why it is not taken. */
export function pasteRupiah(
  text: string,
  maxDigits: number
): { digits: string; trouble: null } | { digits: null; trouble: "unclear" | "size" } {
  const amount = readRupiah(text);
  if (amount === null) return { digits: null, trouble: "unclear" };
  const digits = String(amount);
  return digits.length > maxDigits ? { digits: null, trouble: "size" } : { digits, trouble: null };
}

/** The number as the box shows it. */
export function showDecimal(value: string, kind: DecimalKind, lang: Lang): string {
  if (isUnclear(value)) return value.slice(1);
  if (kind === "quantity") return value.replace(".", decimalMark(lang));
  const [whole, rest] = value.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, groupMark(lang));
  return rest === undefined ? grouped : `${grouped}${decimalMark(lang)}${rest}`;
}

/** One edit in the box. `raw` is what the box holds now and `added` the part
 *  that just went in. Returns the new value, or null to leave it as it was. */
export function editDecimal(
  before: string,
  raw: string,
  added: string,
  kind: DecimalKind,
  lang: Lang,
  max: number = DECIMAL_PLACES[kind]
): string | null {
  const group = groupMark(lang);
  const read = () => readDecimal(raw, kind, lang, max).value ?? `?${raw}`;

  if (raw.trim() === "") return "";
  if (added.length > 1 && /\D/.test(added)) return read();
  if (/[^\d.,-]/.test(added)) return null;
  if (added === "-" && raw.lastIndexOf("-") !== 0) return null;

  if (isUnclear(before)) {
    // "1.234,5" with its tail deleted is still not certainly 1,234.
    if (kind === "quantity" && raw.includes(group)) return `?${raw}`;
    return read();
  }

  let plain: string;
  if (kind === "price") {
    // Someone typing the thousands mark themselves is halfway through a
    // number: hold it as typed until the three digits after it are there.
    if (added === group) return `?${raw}`;
    plain = raw.split(group).join("").split(decimalMark(lang)).join(".");
  } else {
    plain = raw.replace(/,/g, ".");
  }
  if (plain.split(".").length > 2) return null;
  plain = trimZeros(plain);
  if (places(plain) > max && places(plain) > places(before)) {
    // "145.666" in an English price: a third digit after the point means the
    // point was a thousands mark. Hold it all as typed rather than drop one.
    return kind === "price" ? `?${raw}` : null;
  }
  if (wholeDigits(plain) > WHOLE_DIGITS[kind] && wholeDigits(plain) > wholeDigits(before)) return null;
  return plain;
}

/** Units counted in whole pieces: a part of one is a thousand written with a dot. */
const COUNTED = new Set(
  (
    "pcs pc piece pieces buah bh biji bj butir btr lembar lbr sheet sheets potong ptg tusuk slice porsi portion portions serving servings " +
    "cup cups gelas glass glasses botol btl bottle bottles kaleng klg can cans bungkus bks pack packs pak sachet saset pouch " +
    "dus dos box kotak karton krtn krat peti tray ikat roll karung sak tabung galon jerigen ekor papan bag bags"
  ).split(" ")
);
export const isCounted = (unit: string) => COUNTED.has(unit.trim().toLowerCase().replace(/\.$/, ""));

/** "1.500" in a quantity box is read as 1,5 but may have been meant as fifteen
 *  hundred. The two readings, as plain text, when exactly three digits follow
 *  the dot; null when there is nothing to doubt. */
export function twoReadings(value: string): { read: string; thousands: string } | null {
  return /^-?[1-9]\d*\.\d{3}$/.test(value) ? { read: String(Number(value)), thousands: value.replace(".", "") } : null;
}

/** Such a number of whole pieces is not saved before it is written clearly.
 *  `was`: what the box held when the form opened; that is never doubted. */
export const isDoubtful = (value: string, unit: string, was?: string) =>
  value !== was && isCounted(unit) && twoReadings(value) !== null;

/** When the box is left: "9," is 9 and ",5" is 0,5. */
export function settleDecimal(value: string): string {
  if (isUnclear(value)) return value;
  if (!/\d/.test(value)) return "";
  return value.replace(/\.$/, "").replace(/^(-?)\./, "$10.");
}
