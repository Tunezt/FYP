import type { CSSProperties } from "react";
import type { Lang } from "@/lib/i18n";

export type Denom = {
  value: number;
  idLabel: string;
  enLabel: string;
  token: "100k" | "50k" | "20k" | "10k" | "5k" | "2k" | "1k" | null;
};

/** Indonesian Rupiah denominations paired with Bank Indonesia banknote colours
 *  (mapped to muted CSS custom properties in app/pos/pos.css). */
export const IDR_NOTES: Denom[] = [
  { value: 100000, idLabel: "100rb", enLabel: "100k", token: "100k" },
  { value: 50000, idLabel: "50rb", enLabel: "50k", token: "50k" },
  { value: 20000, idLabel: "20rb", enLabel: "20k", token: "20k" },
  { value: 10000, idLabel: "10rb", enLabel: "10k", token: "10k" },
  { value: 5000, idLabel: "5rb", enLabel: "5k", token: "5k" },
  { value: 2000, idLabel: "2rb", enLabel: "2k", token: "2k" },
  { value: 1000, idLabel: "1rb", enLabel: "1k", token: "1k" },
];

const IDR_ALL: Denom[] = [
  ...IDR_NOTES,
  { value: 500, idLabel: "500", enLabel: "500", token: null },
  { value: 200, idLabel: "200", enLabel: "200", token: null },
  { value: 100, idLabel: "100", enLabel: "100", token: null },
];

export function denomStyle(token: Denom["token"]): CSSProperties | undefined {
  if (!token) return undefined;
  return {
    "--chip-bg": `var(--idr-${token}-bg)`,
    "--chip-fg": `var(--idr-${token}-fg)`,
    "--chip-bd": `var(--idr-${token}-bd)`,
  } as CSSProperties;
}

/** Pick the real-banknote colour cue for a rounded quick-cash button.
 *  Exact bill amounts stay neutral porcelain so "Uang pas / Exact" stands apart. */
export function quickCashStyle(amount: number, due: number): CSSProperties | undefined {
  if (amount <= due || amount <= 0) return undefined;
  if (amount % 100000 === 0) return denomStyle("100k");
  if (amount % 50000 === 0) return denomStyle("50k");
  if (amount % 20000 === 0) return denomStyle("20k");
  if (amount % 10000 === 0) return denomStyle("10k");
  if (amount % 5000 === 0) return denomStyle("5k");
  return undefined;
}

export type ChangePart = { count: number; label: string; token: Denom["token"] };

/** Minimal exact Indonesian Rupiah note/coin breakdown for a change amount.
 *  Returns empty when the amount is under Rp 100 or has non-coin remainder. */
export function changeBreakdown(change: number, lang: Lang): ChangePart[] {
  let rem = Math.round(change);
  if (rem < 100 || rem % 100 !== 0) return [];
  const parts: ChangePart[] = [];
  for (const d of IDR_ALL) {
    if (rem >= d.value) {
      const count = Math.floor(rem / d.value);
      rem -= count * d.value;
      parts.push({ count, label: lang === "en" ? d.enLabel : d.idLabel, token: d.token });
    }
  }
  return rem === 0 ? parts : [];
}

/** Build up to 4 clean, high-utility quick-cash amounts (always exact + next
 *  round IDR steps, padding to 4 when possible so the 2x2 / 4-col grid stays balanced). */
export function quickCashOptions(due: number): number[] {
  if (due <= 0) return [];
  const out = [due];
  for (const step of [10000, 20000, 50000, 100000]) {
    const v = Math.ceil(due / step) * step;
    if (v > due && !out.includes(v)) out.push(v);
  }
  if (out.length < 4) {
    const last = out[out.length - 1];
    const next = Math.ceil((last + 1) / 50000) * 50000;
    if (!out.includes(next)) out.push(next);
  }
  return out.slice(0, 4);
}
