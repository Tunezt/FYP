import type { IndexEntry } from "@/components/SectionIndex";
import type { Lang } from "@/lib/i18n";

export const SETTINGS_GROUPS: { label: string; labelEn: string; entries: (IndexEntry & { labelEn: string })[] }[] = [
  {
    label: "Usaha",
    labelEn: "Business",
    entries: [
      { id: "profil", label: "Profil usaha", labelEn: "Business profile" },
      { id: "whatsapp", label: "WhatsApp asisten", labelEn: "WhatsApp assistant" },
      { id: "pajak", label: "Pajak & service", labelEn: "Tax & service" },
      { id: "poin", label: "Program poin", labelEn: "Loyalty points" },
    ],
  },
  {
    label: "Kasir",
    labelEn: "Cashier",
    entries: [
      { id: "staf", label: "Staf kasir", labelEn: "Cashier staff" },
      { id: "kasir", label: "Layar kasir", labelEn: "POS till" },
      { id: "printer", label: "Printer", labelEn: "Printers" },
      { id: "struk", label: "Data di struk", labelEn: "Receipt details" },
      { id: "menu-qr", label: "Menu QR", labelEn: "QR menu" },
    ],
  },
  {
    label: "Data",
    labelEn: "Data",
    entries: [
      { id: "template", label: "Template stok", labelEn: "Stock template" },
      { id: "impor", label: "Impor katalog", labelEn: "Catalog import" },
    ],
  },
];

export const SETTINGS_INDEX: IndexEntry[] = SETTINGS_GROUPS.flatMap((g) => g.entries);

export function settingsGroupsFor(lang: Lang): { label: string; entries: IndexEntry[] }[] {
  return SETTINGS_GROUPS.map((g) => ({
    label: lang === "en" ? g.labelEn : g.label,
    entries: g.entries.map((e) => ({ id: e.id, label: lang === "en" ? e.labelEn : e.label })),
  }));
}

export function settingsIndexFor(lang: Lang): IndexEntry[] {
  return settingsGroupsFor(lang).flatMap((g) => g.entries);
}
