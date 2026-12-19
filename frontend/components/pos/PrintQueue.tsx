"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { IconClose, IconPrinter } from "@/components/icons";
import { getActiveLang, translateApiError, useLang, type Lang } from "@/lib/i18n";
import { clockTime, printKindLabel } from "@/lib/pos";
import { PrintDocument, type PrintDoc } from "@/components/pos/PrintDocument";

// The print queue at the till (prt-4). It says only what is known: a job is
// waiting, being sent, failed, uncertain (a device took it and never answered,
// or said the paper may or may not exist), delivered (the printer accepted it
// but could not confirm), or printed (the printer confirmed it, or a person
// did). Recovery is deliberate: a failed job can be retried; an uncertain one
// needs a marked reprint or a person's confirmation, because paper may already
// exist. A job waiting too long is held (prt-8): no printer takes it until a
// person lets it through (marked TERLAMBAT) or says it is not needed.

export type PrintStatus = "pending" | "held" | "sending" | "uncertain" | "delivered" | "printed" | "failed" | "cancelled";

export type PrintJob = {
  id: string;
  order_id: string;
  printer: "front" | "kitchen";
  kind: string;
  kind_label: string;
  copy_kind: "original" | "reprint";
  status: PrintStatus;
  order_label: string;
  table_label: string | null;
  attempts: number;
  claimed_by: string | null;
  error: string | null;
  confirmed_by_person: boolean;
  evidence: "printer_status" | "bytes_delivered" | null;
  released: boolean;
  withdrawn_by_person: boolean;
  created_at: string;
  claimed_at: string | null;
  printed_at: string | null;
  reprint_of: string | null;
};

export const PRINTER_LABEL = { front: "Printer depan", kitchen: "Printer dapur" } as const;
export const PRINTER_LABEL_EN = { front: "Front printer", kitchen: "Kitchen printer" } as const;
export function printerLabel(printer: "front" | "kitchen", lang: Lang = getActiveLang()): string {
  return lang === "en" ? PRINTER_LABEL_EN[printer] : PRINTER_LABEL[printer];
}

export const PRINT_STATUS: Record<PrintStatus, { text: string; cls: string }> = {
  pending: { text: "Menunggu printer", cls: "pill-quiet" },
  held: { text: "Tertahan", cls: "pill-warn" },
  sending: { text: "Sedang dikirim", cls: "pill-quiet" },
  uncertain: { text: "Belum pasti tercetak", cls: "pill-warn" },
  delivered: { text: "Terkirim ke printer", cls: "pill-quiet" },
  printed: { text: "Tercetak", cls: "pill-good" },
  failed: { text: "Gagal cetak", cls: "pill-bad" },
  cancelled: { text: "Ditarik", cls: "pill-quiet" },
};
export const PRINT_STATUS_EN: Record<PrintStatus, { text: string; cls: string }> = {
  pending: { text: "Waiting for printer", cls: "pill-quiet" },
  held: { text: "Held", cls: "pill-warn" },
  sending: { text: "Sending", cls: "pill-quiet" },
  uncertain: { text: "Print uncertain", cls: "pill-warn" },
  delivered: { text: "Sent to printer", cls: "pill-quiet" },
  printed: { text: "Printed", cls: "pill-good" },
  failed: { text: "Print failed", cls: "pill-bad" },
  cancelled: { text: "Withdrawn", cls: "pill-quiet" },
};
export function printStatusMeta(status: PrintStatus, lang: Lang = getActiveLang()): { text: string; cls: string } {
  return lang === "en" ? PRINT_STATUS_EN[status] : PRINT_STATUS[status];
}

function localizeOrderLabel(raw: string | undefined, lang: Lang): string {
  if (!raw || lang !== "en") return raw ?? "";
  return raw.replace(/^Pesanan\b/i, "Order").replace(/\bTambahan\b/gi, "Add-on").replace(/\bMeja\b/gi, "Table");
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

const DEVICE_STATE: Record<PrintDevice["state"], { text: string; tone: "good" | "warn" | "bad" | "quiet" }> = {
  ready: { text: "Siap", tone: "good" },
  reachable: { text: "Tersambung (status tidak dibaca)", tone: "quiet" },
  paper_low: { text: "Kertas hampir habis", tone: "warn" },
  paper_out: { text: "Kertas habis", tone: "bad" },
  cover_open: { text: "Tutup printer terbuka", tone: "bad" },
  offline: { text: "Tidak terjangkau", tone: "bad" },
  error: { text: "Error", tone: "bad" },
  unknown: { text: "Tidak diketahui", tone: "warn" },
};
const DEVICE_STATE_EN: Record<PrintDevice["state"], { text: string; tone: "good" | "warn" | "bad" | "quiet" }> = {
  ready: { text: "Ready", tone: "good" },
  reachable: { text: "Connected (status unavailable)", tone: "quiet" },
  paper_low: { text: "Paper low", tone: "warn" },
  paper_out: { text: "Out of paper", tone: "bad" },
  cover_open: { text: "Printer cover open", tone: "bad" },
  offline: { text: "Unreachable", tone: "bad" },
  error: { text: "Error", tone: "bad" },
  unknown: { text: "Unknown", tone: "warn" },
};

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
      ? `${printerLabel(d.printer, lang)}: tablet bridge silent since ${clockTime(d.last_seen_at, lang)}. Slips will not print until the bridge restarts.`
      : `${printerLabel(d.printer, lang)}: bridge di tablet tidak melapor sejak ${clockTime(d.last_seen_at, lang)}. Slip tidak akan keluar sampai bridge dijalankan lagi.`;
  }
  if (states[d.state].tone === "bad") {
    return `${printerLabel(d.printer, lang)}: ${states[d.state].text.toLowerCase()}${d.detail ? ` (${d.detail})` : ""}.`;
  }
  return null;
}

/** Per printer: the bridges still reporting; if none is, only the one heard
 *  from last, so a bridge that was replaced or renamed does not nag forever. */
function currentDevices(devices: PrintDevice[]): PrintDevice[] {
  return (["front", "kitchen"] as const).flatMap((printer) => {
    const mine = devices.filter((d) => d.printer === printer);
    const live = mine.filter((d) => !d.silent);
    if (live.length) return live;
    const last = [...mine].sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))[0];
    return last ? [last] : [];
  });
}

export function usePrintQueue(token: string | null) {
  const { lang, t } = useLang();
  const [open, setOpen] = useState<PrintJob[] | null>(null);
  const [devices, setDevices] = useState<PrintDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const [jobs, seen] = await Promise.all([
        api<PrintJob[]>("/pos/print-jobs?scope=open", { token }),
        api<PrintDevice[]>("/pos/printers", { token }).catch(() => null),
      ]);
      setOpen(jobs);
      if (seen) setDevices(currentDevices(seen));
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof ApiError ? e.detail : t("Antrean cetak tidak bisa dimuat", "Could not load print queue"));
    }
  }, [token, t]);
  useEffect(() => {
    void load();
    const id = setInterval(() => document.visibilityState === "visible" && void load(), 6000);
    return () => clearInterval(id);
  }, [load]);
  const attention =
    (open ?? []).filter((j) => j.status === "failed" || j.status === "uncertain" || j.status === "held").length +
    devices.filter(deviceTrouble).length;
  const waiting = (open ?? []).filter((j) => j.status === "pending" || j.status === "sending").length;
  const alerts = devices.map((d) => bridgeAlert(d, lang)).filter((a): a is string => a !== null);
  return { open, devices, error, load, attention, waiting, alerts };
}

/** One job's recovery buttons, shared by the queue and an order's detail. */
export function PrintJobActions({
  job,
  token,
  onChanged,
  onBrowserPrint,
  onPreview,
  compact = false,
}: {
  job: Pick<PrintJob, "id" | "status" | "printer">;
  token: string | null;
  onChanged: () => void;
  onBrowserPrint: (jobId: string) => void;
  onPreview?: (jobId: string) => void; // till-13: see the slip as it prints
  compact?: boolean;
}) {
  const { t } = useLang();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(path: string) {
    setBusy(true);
    setError(null);
    try {
      await api(`/pos/print-jobs/${job.id}/${path}`, { token, body: {} });
      onChanged();
    } catch (e: unknown) {
      setError(e instanceof ApiError ? e.detail : t("Belum tersimpan — coba lagi.", "Not saved — try again."));
      onChanged();
    } finally {
      setBusy(false);
    }
  }
  const btn = `btn-quiet ${compact ? "px-2.5 py-1.5 text-xs" : "px-3 py-2 text-sm"}`;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {onPreview && (
        <button onClick={() => onPreview(job.id)} disabled={busy} className={btn}>
          {t("Lihat slip", "View slip")}
        </button>
      )}
      {job.status === "held" && (
        <button onClick={() => act("release")} disabled={busy} className={btn} title={t("Dicetak dengan tanda TERLAMBAT", "Prints marked LATE")}>
          {t("Cetak sekarang (terlambat)", "Print now (late)")}
        </button>
      )}
      {job.status === "failed" && (
        <button onClick={() => act("retry")} disabled={busy} className={btn}>
          {t("Coba lagi", "Retry")}
        </button>
      )}
      {(job.status === "pending" || job.status === "held" || job.status === "failed") && (
        <button
          onClick={() => onBrowserPrint(job.id)}
          disabled={busy}
          className={btn}
          title={
            job.printer === "kitchen"
              ? t("Cadangan manual: dicetak di printer tablet ini, lalu diantar ke dapur", "Manual fallback: print on this tablet's printer and carry to kitchen")
              : t("Cadangan manual: dialog cetak browser", "Manual fallback: browser print dialog")
          }
        >
          {t("Cetak manual", "Manual print")}
        </button>
      )}
      {job.status === "uncertain" && (
        <button onClick={() => act("confirm")} disabled={busy} className={btn}>
          {t("Kertas sudah ada", "Paper printed")}
        </button>
      )}
      {(job.status === "uncertain" || job.status === "printed" || job.status === "delivered" || job.status === "failed") && (
        <button onClick={() => act("reprint")} disabled={busy} className={btn}>
          {t("Cetak ulang", "Reprint")}
        </button>
      )}
      {(job.status === "held" || job.status === "failed") && (
        <button onClick={() => act("withdraw")} disabled={busy} className={btn}>
          {t("Tidak perlu dicetak", "Skip printing")}
        </button>
      )}
      {error && <span className="text-xs text-[color:var(--bad)]">{error}</span>}
    </div>
  );
}

export function PrintQueueSheet({
  token,
  queue,
  onClose,
  onBrowserPrint,
  onPreview,
}: {
  token: string | null;
  queue: ReturnType<typeof usePrintQueue>;
  onClose: () => void;
  onBrowserPrint: (jobId: string) => void;
  onPreview?: (jobId: string) => void;
}) {
  const { lang, t } = useLang();
  const [tab, setTab] = useState<"open" | "recent">("open");
  const [recent, setRecent] = useState<PrintJob[] | null>(null);
  useEffect(() => {
    if (tab !== "recent") return;
    api<PrintJob[]>("/pos/print-jobs?scope=recent", { token }).then(setRecent).catch(() => setRecent([]));
  }, [tab, token, queue.open]);
  const rows = tab === "open" ? queue.open : recent;

  return (
    <div className="sheet-scrim z-[56]" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={t("Antrean cetak", "Print queue")} className="sheet-panel sm:max-w-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 px-5 pb-2 pt-4">
          <div>
            <h2 className="text-[19px] font-semibold tracking-[-0.015em]">{t("Antrean cetak", "Print queue")}</h2>
            <p className="ink-soft text-[13px]">
              {t(
                'Struk dan slip bar ke printer depan, slip dapur ke printer dapur. "Tercetak" hanya kalau printer melapor atau kamu konfirmasi.',
                'Receipts and bar slips go to the front printer; kitchen slips go to the kitchen printer. "Printed" only appears when confirmed.'
              )}
            </p>
          </div>
          <button onClick={onClose} aria-label={t("Tutup", "Close")} className="icon-btn ink-soft -mr-2 h-10 w-10 shrink-0 rounded-full">
            <IconClose className="h-5 w-5" />
          </button>
        </div>
        <div className="px-5">
          <div className="segmented flex w-full" role="tablist">
            <button role="tab" aria-selected={tab === "open"} onClick={() => setTab("open")} className="segmented-item min-h-[2.5rem] flex-1">
              {t("Perlu perhatian", "Needs attention")} <span className="tabular-nums">{queue.open?.length ?? 0}</span>
            </button>
            <button role="tab" aria-selected={tab === "recent"} onClick={() => setTab("recent")} className="segmented-item min-h-[2.5rem] flex-1">
              {t("12 jam terakhir", "Last 12 hours")}
            </button>
          </div>
          {queue.error && (
            <p className="notice notice-warn mt-2 text-sm">
              {queue.error} — {t("status di bawah mungkin tidak terbaru.", "status below may be outdated.")}
            </p>
          )}
          <PrinterDevices devices={queue.devices} />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-3">
          {rows === null ? (
            <p className="ink-soft py-8 text-center text-sm">{t("Memuat…", "Loading…")}</p>
          ) : rows.length === 0 ? (
            <p className="ink-soft py-8 text-center text-sm">
              {tab === "open"
                ? t("Tidak ada yang menunggu. Semua slip sudah tercetak atau ditarik.", "Nothing waiting. Every slip is printed or withdrawn.")
                : t("Belum ada cetakan.", "No print jobs yet.")}
            </p>
          ) : (
            <ul className="hairline-t">
              {rows.map((j) => {
                const st = printStatusMeta(j.status, lang);
                return (
                <li key={j.id} className="hairline-b py-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[15px] font-semibold">
                        {j.table_label ? `${localizeOrderLabel(j.table_label, lang)} · ` : ""}
                        {localizeOrderLabel(j.order_label, lang)}
                      </p>
                      <p className="ink-soft text-[13px]">
                        {printKindLabel(j.kind, lang)}
                        {j.copy_kind === "reprint" ? t(" · cetak ulang", " · reprint") : ""} · {printerLabel(j.printer, lang)} · {clockTime(j.created_at, lang)}
                        {j.attempts > 1 ? t(` · percobaan ke-${j.attempts}`, ` · attempt #${j.attempts}`) : ""}
                      </p>
                      {j.error && (
                        <p className="text-[13px]" style={{ color: j.status === "pending" ? "var(--ink-soft)" : "var(--bad)" }}>
                          {translateApiError(j.error, lang)}
                        </p>
                      )}
                      {j.status === "held" && (
                        <p className="text-[13px]" style={{ color: "var(--warn)" }}>
                          {t(
                            "Menunggu lebih dari 15 menit. Printer tidak mencetaknya sendiri supaya pesanan lama tidak keluar seperti pesanan baru.",
                            "Waited over 15 minutes. Held so an old order does not suddenly print like a new one."
                          )}
                        </p>
                      )}
                      {j.status === "delivered" && (
                        <p className="ink-soft text-[13px]">
                          {t("Printer menerima slip ini, tapi tidak bisa memastikan kertasnya keluar.", "Printer accepted this slip, but could not confirm paper output.")}
                        </p>
                      )}
                      {j.released && j.status !== "printed" && (
                        <p className="ink-soft text-[13px]">{t("Akan dicetak dengan tanda TERLAMBAT.", "Will print marked LATE.")}</p>
                      )}
                      {j.status === "uncertain" && !j.error && (
                        <p className="text-[13px]" style={{ color: "var(--warn)" }}>
                          {t(
                            "Printer mengambil slip ini tapi tidak melapor. Cek kertasnya dulu sebelum mencetak ulang.",
                            "Printer picked up this slip without confirming. Check the paper before reprinting."
                          )}
                        </p>
                      )}
                    </div>
                    <span className={`${st.cls} shrink-0`}>
                      {st.text}
                      {j.status === "printed" && j.confirmed_by_person ? t(" (dikonfirmasi)", " (confirmed)") : ""}
                    </span>
                  </div>
                  <div className="mt-2">
                    <PrintJobActions job={j} token={token} onChanged={() => void queue.load()} onBrowserPrint={onBrowserPrint} onPreview={onPreview} compact />
                  </div>
                </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

/** One line per printer from what its bridge last reported. Nothing is shown
 *  until a bridge has reported at all, so a till without one looks as before. */
function PrinterDevices({ devices }: { devices: PrintDevice[] }) {
  const { lang, isEn, t } = useLang();
  if (devices.length === 0) return null;
  const states = isEn ? DEVICE_STATE_EN : DEVICE_STATE;
  return (
    <ul className="mt-2 space-y-1">
      {devices.map((d) => {
        const st = states[d.state];
        const color = d.silent ? "var(--warn)" : { good: "var(--good)", warn: "var(--warn)", bad: "var(--bad)", quiet: "var(--ink-soft)" }[st.tone];
        return (
          <li key={`${d.printer}:${d.device}`} className="flex flex-wrap items-baseline justify-between gap-x-3 text-[13px]">
            <span>
              <span className="font-semibold">{printerLabel(d.printer, lang)}</span>
              <span className="ink-faint"> · {d.device}</span>
            </span>
            <span style={{ color }}>
              {d.silent ? t(`Tidak melapor sejak ${clockTime(d.last_seen_at, lang)}`, `Silent since ${clockTime(d.last_seen_at, lang)}`) : st.text}
              {!d.silent && d.detail && st.tone !== "good" && st.text !== d.detail ? ` — ${d.detail}` : ""}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** Manual fallback through the browser's print dialog. The job is taken, the
 *  slip is shown and printed, and then the person is asked. A closed dialog is
 *  not proof of paper, so nothing is marked printed without that answer. */
export function BrowserPrintSheet({
  jobId,
  token,
  onDone,
  previewOnly = false,
}: {
  jobId: string;
  token: string | null;
  onDone: () => void;
  previewOnly?: boolean; // till-13: look at any slip, printed or not, without taking it
}) {
  const { lang, t } = useLang();
  const [doc, setDoc] = useState<PrintDoc | null>(null);
  const [meta, setMeta] = useState<{ printer: "front" | "kitchen"; kind?: string; kind_label?: string; order_label?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  // Preview first; the job is only taken when the dialog is actually opened.
  useEffect(() => {
    api<{ document: PrintDoc; printer: "front" | "kitchen"; kind?: string; kind_label?: string; order_label?: string }>(`/pos/print-jobs/${jobId}`, { token })
      .then((j) => {
        setDoc(j.document);
        setMeta({ printer: j.printer, kind: j.kind ?? j.document.kind, kind_label: j.kind_label, order_label: j.order_label });
      })
      .catch((e: unknown) => setError(e instanceof ApiError ? e.detail : t("Slip tidak bisa diambil", "Could not load slip")));
  }, [jobId, token, t]);

  async function openDialog() {
    setBusy(true);
    setError(null);
    try {
      await api(`/pos/print-jobs/${jobId}/browser`, { token, body: {} });
      window.print();
      setAsked(true);
    } catch (e: unknown) {
      setError(e instanceof ApiError ? e.detail : t("Slip tidak bisa diambil — coba lagi", "Could not load slip — try again"));
    } finally {
      setBusy(false);
    }
  }

  async function answer(ok: boolean) {
    setBusy(true);
    try {
      await api(`/pos/print-jobs/${jobId}/browser-result`, { token, body: { ok } });
      onDone();
    } catch (e: unknown) {
      setError(e instanceof ApiError ? e.detail : t("Belum tersimpan — coba lagi", "Not saved — try again"));
      setBusy(false);
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !asked) onDone();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [asked, onDone]);

  const previewTitle = meta?.kind ? printKindLabel(meta.kind, lang) : meta?.kind_label ?? t("Lihat slip", "View slip");
  const orderSub = meta?.order_label ? localizeOrderLabel(meta.order_label, lang) : null;

  return (
    <div className="sheet-scrim z-[65] items-center p-4 print:bg-transparent print:p-0 print:backdrop-blur-none" onClick={() => !asked && onDone()}>
      <style>{`@media print { body * { visibility: hidden; } #browser-slip, #browser-slip * { visibility: visible; } #browser-slip { position: absolute; left: 0; top: 0; width: 80mm; } .slip-print-panel, .slip-print-tray { max-height: none !important; overflow: visible !important; } }`}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="browser-print-title"
        className="slip-print-panel sheet-panel w-full sm:max-w-md print:shadow-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 pb-3.5 pt-4 print:hidden">
          <p id="browser-print-title" className="flex items-center gap-2 text-[17px] font-semibold tracking-[-0.015em]">
            <IconPrinter className="h-5 w-5 shrink-0" />
            <span>
              {previewOnly ? previewTitle : t("Cetak manual lewat browser", "Manual browser print")}
              {previewOnly && orderSub ? <span className="ink-soft font-normal"> · {orderSub}</span> : null}
            </span>
          </p>
          <p className="ink-soft mt-0.5 text-[13px]">
            {previewOnly
              ? t(
                  `Seperti yang keluar di ${meta?.printer === "kitchen" ? "printer dapur" : "printer depan"}, kertas 80 mm.`,
                  `As printed on the ${meta?.printer === "kitchen" ? "kitchen printer" : "front printer"}, 80 mm paper.`
                )
              : meta?.printer === "kitchen"
                ? t(
                    "Slip dapur. Dicetak di printer yang tersambung ke tablet ini (biasanya printer depan) — antar kertasnya ke dapur.",
                    "Kitchen slip. Prints on this tablet's printer (usually front) — carry the paper to the kitchen."
                  )
                : t(
                    "Cadangan kalau printer belum tersambung otomatis. Pilih printer depan di dialog cetak.",
                    "Fallback when automatic printing is offline. Choose the front printer in the print dialog."
                  )}
          </p>
        </div>
        {error && <p className="notice notice-bad mx-5 mb-3 print:hidden">{error}</p>}
        {doc && (
          <div className="slip-print-tray hairline-t hairline-b min-h-0 flex-1 overflow-y-auto bg-[color:var(--surface-inset)] px-4 py-5 print:border-0 print:bg-white print:p-0">
            <div className="mx-auto w-fit shadow-[0_6px_22px_-8px_rgba(36,36,38,0.22)] print:m-0 print:shadow-none">
              <PrintDocument doc={doc} id="browser-slip" />
            </div>
          </div>
        )}
        <div className="px-5 pb-4 pt-3.5 print:hidden">
          {previewOnly ? (
            <button type="button" onClick={onDone} className="btn-quiet w-full py-2.5 text-sm">
              {t("Tutup", "Close")}
            </button>
          ) : !asked ? (
            <div className="flex gap-2">
              <button type="button" onClick={onDone} className="btn-quiet px-4 py-2.5 text-sm" disabled={busy}>
                {t("Tutup", "Close")}
              </button>
              <button type="button" onClick={() => void openDialog()} disabled={!doc || busy} className="btn-accent flex-1 py-2.5 text-sm">
                {t("Buka dialog cetak", "Open print dialog")}
              </button>
            </div>
          ) : (
            <>
              <p className="text-[15px] font-semibold">{t("Apakah kertasnya keluar dengan benar?", "Did the paper print properly?")}</p>
              <div className="mt-2 flex gap-2">
                <button type="button" onClick={() => answer(false)} disabled={busy} className="btn-quiet flex-1 py-2.5 text-sm">
                  {t("Tidak keluar", "Did not print")}
                </button>
                <button type="button" onClick={() => answer(true)} disabled={busy} className="btn-accent flex-1 py-2.5 text-sm">
                  {t("Ya, sudah tercetak", "Yes, printed")}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
