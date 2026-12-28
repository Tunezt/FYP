// What the till says about a printer and the program that feeds it.

import { getActiveLang, type Lang } from "@/lib/i18n";
import { clockTime } from "@/lib/pos";

export const PRINTER_LABEL = { front: "Printer depan", kitchen: "Printer dapur" } as const;
export const PRINTER_LABEL_EN = { front: "Front printer", kitchen: "Kitchen printer" } as const;
export function printerLabel(printer: "front" | "kitchen", lang: Lang = getActiveLang()): string {
  return lang === "en" ? PRINTER_LABEL_EN[printer] : PRINTER_LABEL[printer];
}

// What a print bridge last said about its printer (prt-8).
export type PrintDevice = {
  printer: "front" | "kitchen";
  device: string;
  state: "ready" | "reachable" | "paper_low" | "paper_out" | "cover_open" | "offline" | "error" | "unknown";
  detail: string | null;
  version: string | null;
  last_seen_at: string;
  silent: boolean;
};

export const DEVICE_STATE: Record<PrintDevice["state"], { text: string; tone: "good" | "warn" | "bad" | "quiet" }> = {
  ready: { text: "Siap", tone: "good" },
  reachable: { text: "Tersambung (status tidak dibaca)", tone: "quiet" },
  paper_low: { text: "Kertas hampir habis", tone: "warn" },
  paper_out: { text: "Kertas habis", tone: "bad" },
  cover_open: { text: "Tutup printer terbuka", tone: "bad" },
  offline: { text: "Tidak terjangkau", tone: "bad" },
  error: { text: "Error", tone: "bad" },
  unknown: { text: "Tidak diketahui", tone: "warn" },
};
export const DEVICE_STATE_EN: Record<PrintDevice["state"], { text: string; tone: "good" | "warn" | "bad" | "quiet" }> = {
  ready: { text: "Ready", tone: "good" },
  reachable: { text: "Connected (status unavailable)", tone: "quiet" },
  paper_low: { text: "Paper low", tone: "warn" },
  paper_out: { text: "Out of paper", tone: "bad" },
  cover_open: { text: "Printer cover open", tone: "bad" },
  offline: { text: "Unreachable", tone: "bad" },
  error: { text: "Error", tone: "bad" },
  unknown: { text: "Unknown", tone: "warn" },
};

/** What the program adds to the state. It writes Indonesian, and for paper and
 *  cover it only names the state again: that is not said a second time. */
export function moreThanState(d: PrintDevice): string | null {
  const bare = (words: string) => words.trim().replace(/\.$/, "").toLowerCase();
  return d.detail && bare(d.detail) !== bare(DEVICE_STATE[d.state].text) ? d.detail : null;
}

export function deviceTrouble(d: PrintDevice): boolean {
  return d.silent || DEVICE_STATE[d.state].tone === "bad";
}

/** What to say about a printer whose bridge has stopped reporting, or whose
 *  printer it cannot reach. `silent` is decided by the server from the last
 *  heartbeat it received: a bridge that has been killed, frozen or unplugged
 *  cannot tell us itself, so nothing here depends on it doing so. */
export function bridgeAlert(d: PrintDevice, lang: Lang = getActiveLang()): string | null {
  const en = lang === "en";
  const states = en ? DEVICE_STATE_EN : DEVICE_STATE;
  if (d.silent) {
    return en
      ? `${printerLabel(d.printer, lang)}: printer app on the tablet silent since ${clockTime(d.last_seen_at, lang)}. Slips will not print until it restarts.`
      : `${printerLabel(d.printer, lang)}: program printer di tablet tidak melapor sejak ${clockTime(d.last_seen_at, lang)}. Slip tidak akan keluar sampai dijalankan lagi.`;
  }
  if (states[d.state].tone === "bad") {
    const more = moreThanState(d);
    return `${printerLabel(d.printer, lang)}: ${states[d.state].text.toLowerCase()}${more ? ` (${more})` : ""}.`;
  }
  return null;
}
