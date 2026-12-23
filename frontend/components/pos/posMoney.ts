import type { Lang } from "@/lib/i18n";

export type Denom = {
  value: number;
  idLabel: string;
  enLabel: string;
};

/** The Rupiah notes a drawer is counted in, largest first. */
export const IDR_NOTES: Denom[] = [
  { value: 100000, idLabel: "100rb", enLabel: "100k" },
  { value: 50000, idLabel: "50rb", enLabel: "50k" },
  { value: 20000, idLabel: "20rb", enLabel: "20k" },
  { value: 10000, idLabel: "10rb", enLabel: "10k" },
  { value: 5000, idLabel: "5rb", enLabel: "5k" },
  { value: 2000, idLabel: "2rb", enLabel: "2k" },
  { value: 1000, idLabel: "1rb", enLabel: "1k" },
];

const IDR_ALL: Denom[] = [
  ...IDR_NOTES,
  { value: 500, idLabel: "500", enLabel: "500" },
  { value: 200, idLabel: "200", enLabel: "200" },
  { value: 100, idLabel: "100", enLabel: "100" },
];

export type ChangePart = { count: number; label: string };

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
      parts.push({ count, label: lang === "en" ? d.enLabel : d.idLabel });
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
