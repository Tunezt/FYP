import { getActiveLang, type Lang } from "@/lib/i18n";

const idr = new Intl.NumberFormat("id-ID", {
  style: "currency",
  currency: "IDR",
  maximumFractionDigits: 0,
});
const numId = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });
const numEn = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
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
  return (lang === "en" ? numEn : numId).format(Number(amount));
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

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
}
