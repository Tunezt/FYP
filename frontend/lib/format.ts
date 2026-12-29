import { getActiveLang, type Lang } from "@/lib/i18n";

const idr = new Intl.NumberFormat("id-ID", {
  style: "currency",
  currency: "IDR",
  maximumFractionDigits: 0,
});
const numId = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });
const numEn = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const smallId = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 3 });
const smallEn = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
const intEn = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export function formatRupiah(amount: number | string, lang: Lang = getActiveLang()): string {
  const n = Number(amount);
  if (lang === "en") {
    const sign = n < 0 ? "-" : "";
    return `${sign}Rp\u00A0${intEn.format(Math.round(Math.abs(n)))}`;
  }
  return idr.format(n).replace(/Rp\s+/g, "Rp\u00A0");
}

export function formatQty(amount: number | string, lang: Lang = getActiveLang()): string {
  const n = Number(amount);
  // 0,035 kg is not 0,04: under 0.1 the third decimal, as the server writes it (velocity.stock_text).
  if (Math.abs(n) < 0.1) return (lang === "en" ? smallEn : smallId).format(n);
  return (lang === "en" ? numEn : numId).format(n);
}

/** What is used per day: one decimal, and under 1 the first two digits that say
 *  something ("0,28 kg/hari"), as in the warnings of the server. */
export function formatUsage(perDay: number, lang: Lang = getActiveLang()): string {
  const digits = perDay > 0 && perDay < 1 ? Math.min(6, Math.max(1, 1 - Math.floor(Math.log10(perDay)))) : 1;
  return new Intl.NumberFormat(lang === "en" ? "en-US" : "id-ID", { maximumFractionDigits: digits }).format(perDay);
}

/** "±0,5 hari". A little left is "<0,1 hari", not "±0 hari", as in the warnings
 *  of the server (velocity.days_text). */
export function formatDaysLeft(days: number, lang: Lang = getActiveLang()): string {
  const n = formatQty(days, lang);
  const text = n === "0" ? (lang === "en" ? "<0.1" : "<0,1") : `${lang === "en" ? "~" : "±"}${n}`;
  return lang === "en" ? `${text} ${text === "~1" ? "day" : "days"}` : `${text} hari`;
}

/** Compact Rupiah for chart axes — "1,5jt" / "500rb" in Indonesian, "1.5M" / "500K" in English. */
export function formatCompactRupiah(amount: number, lang: Lang = getActiveLang()): string {
  const abs = Math.abs(amount);
  const sign = amount < 0 ? "-" : "";
  if (abs === 0) return "0";
  const fmt = lang === "en" ? numEn : numId;
  if (abs >= 1_000_000) {
    const m = abs / 1_000_000;
    return `${sign}${fmt.format(Number(m.toFixed(m >= 10 ? 0 : 1)))}${lang === "en" ? "M" : "jt"}`;
  }
  if (abs >= 1_000) {
    const k = abs / 1_000;
    return `${sign}${fmt.format(Number(k.toFixed(k >= 10 ? 0 : 1)))}${lang === "en" ? "K" : "rb"}`;
  }
  return `${sign}${fmt.format(abs)}`;
}

/** An alert as the server stored it, with its numbers written the way the owner
 *  reads them. Older stock alerts carry the raw usage ("@ 2.571/hari"), which
 *  reads as two thousand; rupiah such as "Rp 145.000" is left alone. */
export function formatAlertText(message: string, isEn: boolean): string {
  const text = message
    .replace(/Rp\s+/g, "Rp\u00A0")
    .replace(/\((\d+(?:\.\d+)?) ([^()@]*)@ (\d+\.\d+)(?=\/(hari|day))/g, (_, stock: string, unit: string, usage: string) => {
      const n = Number(usage);
      return `(${Number(stock)} ${unit}@ ${n < 1 ? Number(n.toPrecision(2)) : Number(n.toFixed(1))}`;
    });
  return isEn ? text : text.replace(/(\d+)\.(\d{1,2})(?!\d)/g, "$1,$2");
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
}
