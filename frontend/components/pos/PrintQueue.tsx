"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError, sayFailure, type Seen } from "@/lib/api";
import { isEarlierDay } from "@/lib/cafe-clock";
import { shortDateLabel, weekdayLabel } from "@/lib/dates";
import { eachSlip, oldSlips } from "@/lib/old-slips";
import { IconDots, Sheet, SheetBody, tableName } from "@/components/pos/parts";
import { getActiveLang, translateApiError, useLang, type Lang } from "@/lib/i18n";
import { clockTime, printKindLabel } from "@/lib/pos";
import { bridgeAlert, DEVICE_STATE, DEVICE_STATE_EN, deviceTrouble, moreThanState, printerLabel, type PrintDevice } from "@/lib/printer";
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
  moved?: boolean; // a PINDAH MEJA slip; an older server does not say
};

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
  const jobsSeen = useRef<Seen>(null);
  const load = useCallback(async () => {
    try {
      const [jobs, seen] = await Promise.all([
        api<PrintJob[]>("/pos/print-jobs?scope=open", { token, seen: jobsSeen }),
        api<PrintDevice[]>("/pos/printers", { token }).catch(() => null),
      ]);
      setOpen(jobs);
      if (seen) setDevices(currentDevices(seen));
      setError(null);
    } catch (e: unknown) {
      setError(sayFailure(e, t("Antrean cetak tidak bisa dimuat", "Could not load print queue")));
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

/** One slip on one row, shared by the queue and an order's detail: what it is
 *  on the left, the step that settles it on the right, and every other step
 *  behind "Lainnya". `compact` leaves the row to the status and that button. */
export function PrintJobRow({
  job,
  title,
  meta,
  pill,
  children,
  compact = false,
  token,
  onChanged,
  onBrowserPrint,
  onPreview,
}: {
  job: Pick<PrintJob, "id" | "status" | "printer">;
  title: ReactNode;
  meta: ReactNode;
  pill: ReactNode;
  /** What only this slip has to say: its error, or how it will print. */
  children?: ReactNode;
  compact?: boolean;
  token: string | null;
  onChanged: () => void;
  onBrowserPrint: (jobId: string) => void;
  onPreview?: (jobId: string) => void; // till-13: see the slip as it prints
}) {
  const [more, setMore] = useState(false);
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
      setError(sayFailure(e, t("Belum tersimpan — coba lagi.", "Not saved — try again.")));
      onChanged();
    } finally {
      setBusy(false);
    }
  }
  const { status } = job;
  type Step = { id: string; text: string; title?: string; run: () => void };
  const steps = (
    [
      onPreview && { id: "view", text: t("Lihat slip", "View slip"), run: () => onPreview(job.id) },
      status === "held" && {
        id: "release",
        text: t("Cetak sekarang (terlambat)", "Print now (late)"),
        title: t("Dicetak dengan tanda TERLAMBAT", "Prints marked LATE"),
        run: () => void act("release"),
      },
      status === "failed" && { id: "retry", text: t("Coba lagi", "Retry"), run: () => void act("retry") },
      (status === "pending" || status === "held" || status === "failed") && {
        id: "manual",
        text: t("Cetak manual", "Manual print"),
        title:
          job.printer === "kitchen"
            ? t("Cadangan manual: dicetak di printer tablet ini, lalu diantar ke dapur", "Manual fallback: print on this tablet's printer and carry to kitchen")
            : t("Cadangan manual: dialog cetak browser", "Manual fallback: browser print dialog"),
        run: () => onBrowserPrint(job.id),
      },
      status === "uncertain" && { id: "confirm", text: t("Kertas sudah ada", "Paper printed"), run: () => void act("confirm") },
      (status === "uncertain" || status === "printed" || status === "delivered" || status === "failed") && {
        id: "reprint",
        text: t("Cetak ulang", "Reprint"),
        run: () => void act("reprint"),
      },
      (status === "held" || status === "failed") && { id: "withdraw", text: t("Tidak perlu dicetak", "Skip printing"), run: () => void act("withdraw") },
    ] as (Step | false | undefined)[]
  ).filter((s): s is Step => Boolean(s));
  const settles = { held: "release", failed: "retry", uncertain: "confirm" } as Partial<Record<PrintStatus, string>>;
  const main = compact ? undefined : steps.find((s) => s.id === (settles[status] ?? "view"));
  const rest = steps.filter((s) => s !== main);
  return (
    <li className={`border-b border-[color:var(--border)] last:border-b-0 ${compact ? "py-1.5" : "py-3"}`}>
      <div className={`flex items-center gap-2 ${compact ? "min-h-[2.75rem]" : "min-h-[4rem] flex-wrap"}`}>
        <div className={`min-w-0 pr-1 ${compact ? "flex-1" : "grow basis-36"}`}>
          <p className={`font-semibold leading-snug ${compact ? "text-[15px]" : "text-[16px]"}`}>{title}</p>
          <p className="ink-soft text-[14px] font-medium leading-snug tabular-nums">{meta}</p>
          {!compact && <p className="mt-1 leading-none">{pill}</p>}
        </div>
        {compact && pill}
        {main && (
          <button type="button" onClick={main.run} disabled={busy} title={main.title} className="till-btn !min-h-[2.75rem] shrink-0 !px-3.5 !text-[14px]">
            {main.text}
          </button>
        )}
        {rest.length > 0 && (
          <button type="button" onClick={() => setMore((v) => !v)} aria-expanded={more} aria-label={t("Lainnya", "More")} title={t("Lainnya", "More")} className="till-icon">
            <IconDots className="h-5 w-5" />
          </button>
        )}
      </div>
      {children}
      {more && rest.length > 0 && (
        <div className="flex flex-wrap gap-2 pb-1 pt-2">
          {rest.map((s) => (
            <button key={s.id} type="button" onClick={s.run} disabled={busy} title={s.title} className="till-btn !min-h-[2.75rem] flex-auto !px-3 !text-[14px]">
              {s.text}
            </button>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="pt-1 text-[14px] font-semibold text-[color:var(--bad)]">
          {error}
        </p>
      )}
    </li>
  );
}

/** One question for all slips of earlier days: how many, and from when. */
function OldSlipsSheet({ slips, token, onChanged, onClose }: { slips: PrintJob[]; token: string | null; onChanged: () => Promise<void>; onClose: () => void }) {
  const { lang, isEn, t } = useLang();
  // As they were when it was asked: the list behind it goes on being refreshed.
  const [ids, setIds] = useState(() => slips.map((s) => s.id));
  const [days] = useState(() => [...new Set([slips[0], slips[slips.length - 1]].map((s) => weekdayLabel(new Date(s.created_at), undefined, lang)))]);
  const [done, setDone] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = done !== null;
  const count = ids.length;
  const many = isEn ? `${count} old ${count === 1 ? "slip" : "slips"}` : `${count} slip lama`;
  async function putAway() {
    if (busy) return;
    setDone(0);
    setError(null);
    const { left, error: why } = await eachSlip(
      ids,
      (id) =>
        api(`/pos/print-jobs/${id}/withdraw`, { token, body: {} }).then(
          () => undefined,
          (e: unknown) => {
            // Settled meanwhile on another screen: nothing left to do for this one.
            if (!(e instanceof ApiError && e.decided && (e.status === 409 || e.status === 404))) throw e;
          }
        ),
      setDone
    );
    await onChanged();
    if (!left.length) return onClose();
    setIds(left);
    setDone(null);
    setError(sayFailure(why, t("Belum tersimpan — coba lagi.", "Not saved — try again.")));
  }
  return (
    <Sheet
      z={60}
      title={t(`Singkirkan ${many}?`, `Put away ${many}?`)}
      sub={days.length > 1 ? t(`Dari ${days[0]} sampai ${days[1]}.`, `From ${days[0]} to ${days[1]}.`) : t(`Dari ${days[0]}.`, `From ${days[0]}.`)}
      onClose={() => !busy && onClose()}
      footer={
        <div className="flex gap-3 pb-7">
          <button type="button" onClick={onClose} disabled={busy} className="till-btn till-btn-lg min-w-[7.5rem]">
            {t("Kembali", "Back")}
          </button>
          <button type="button" onClick={() => void putAway()} disabled={busy} className="till-btn till-btn-lg flex-1 tabular-nums" data-tone="primary">
            {busy ? t(`Menyimpan ${done} dari ${count}…`, `Saving ${done} of ${count}…`) : t("Ya, singkirkan", "Yes, put away")}
          </button>
        </div>
      }
    >
      <SheetBody className="!pt-5">
        <p className="text-[17px] font-medium leading-relaxed">
          {t(
            "Slip ini hilang dari antrean dan tidak dicetak. Pesanan dan uangnya tidak berubah. Slip hari ini tetap di antrean.",
            "These slips leave the queue and are not printed. Their orders and money do not change. Today's slips stay in the queue."
          )}
        </p>
        {error && (
          <p role="alert" className="till-notice mt-4" data-tone="bad">
            {error}
          </p>
        )}
      </SheetBody>
    </Sheet>
  );
}

export function PrintQueueSheet({
  token,
  queue,
  dayStart,
  onClose,
  onBrowserPrint,
  onPreview,
}: {
  token: string | null;
  queue: ReturnType<typeof usePrintQueue>;
  /** The hour the café's day starts; an older server does not say. */
  dayStart?: number;
  onClose: () => void;
  onBrowserPrint: (jobId: string) => void;
  onPreview?: (jobId: string) => void;
}) {
  const { lang, t } = useLang();
  const [tab, setTab] = useState<"open" | "recent">("open");
  const old = oldSlips(queue.open ?? [], dayStart);
  const [putAway, setPutAway] = useState<PrintJob[] | null>(null);
  const [recent, setRecent] = useState<PrintJob[] | null>(null);
  const [recentFailed, setRecentFailed] = useState(false);
  useEffect(() => {
    if (tab !== "recent") return;
    // Asked again with every fresh queue, so a failure repairs itself within seconds.
    api<PrintJob[]>("/pos/print-jobs?scope=recent", { token })
      .then((jobs) => {
        setRecent(jobs);
        setRecentFailed(false);
      })
      .catch(() => setRecentFailed(true));
  }, [tab, token, queue.open]);
  const rows = tab === "open" ? queue.open : recent;
  const troubled = queue.devices.filter(deviceTrouble).length;
  // One heading per order, in the order the server lists them.
  const groups: { key: string; heading: string; jobs: PrintJob[] }[] = [];
  for (const j of rows ?? []) {
    const table = j.table_label ? `${tableName(j.table_label, lang)} · ` : "";
    const heading = `${table}${localizeOrderLabel(j.order_label, lang)}`;
    const key = `${j.order_id}|${heading}`;
    const group = groups.find((g) => g.key === key);
    if (group) group.jobs.push(j);
    else groups.push({ key, heading, jobs: [j] });
  }
  // What a status means is said once, above the list, not on every slip.
  const has = (status: PrintStatus) => (rows ?? []).some((j) => j.status === status && !(status === "uncertain" && j.error));
  const meanings = (
    [
      has("held") && {
        status: "held",
        text: t(
          "Menunggu lebih dari 15 menit. Printer tidak mencetaknya sendiri supaya pesanan lama tidak keluar seperti pesanan baru.",
          "Waited over 15 minutes. Held so an old order does not suddenly print like a new one."
        ),
      },
      has("uncertain") && {
        status: "uncertain",
        text: t(
          "Printer mengambil slip ini tapi tidak melapor. Cek kertasnya dulu sebelum mencetak ulang.",
          "Printer picked up this slip without confirming. Check the paper before reprinting."
        ),
      },
      has("delivered") && {
        status: "delivered",
        text: t("Printer menerima slip ini, tapi tidak bisa memastikan kertasnya keluar.", "Printer accepted this slip, but could not confirm paper output."),
      },
    ] as ({ status: PrintStatus; text: string } | false)[]
  ).filter((m): m is { status: PrintStatus; text: string } => Boolean(m));

  if (putAway) return <OldSlipsSheet slips={putAway} token={token} onChanged={queue.load} onClose={() => setPutAway(null)} />;
  return (
    <Sheet
      z={56}
      title={t("Antrean cetak", "Print queue")}
      sub={t(
        'Struk dan slip bar ke printer depan, slip dapur ke printer dapur. "Tercetak" hanya kalau printer melapor atau kamu konfirmasi.',
        'Receipts and bar slips go to the front printer; kitchen slips go to the kitchen printer. "Printed" only appears when confirmed.'
      )}
      onClose={onClose}
    >
      <div className="flex-none px-6 sm:px-8">
        <div className="grid grid-cols-2 gap-2.5" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "open"} onClick={() => setTab("open")} className="till-btn">
            {t("Perlu perhatian", "Needs attention")} <span className="tabular-nums">{queue.open?.length ?? 0}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === "recent"} onClick={() => setTab("recent")} className="till-btn">
            {t("12 jam terakhir", "Last 12 hours")}
          </button>
        </div>
        {/* The bar counts what needs a person, the tab counts every slip: say how they add up. */}
        {tab === "open" && (queue.waiting > 0 || troubled > 0) && (
          <p className="mt-3 text-[15px] font-semibold tabular-nums" role="status">
            {[
              queue.attention > 0 ? t(`${queue.attention} perlu dicek`, `${queue.attention} to check`) : null,
              queue.waiting > 0 ? t(`${queue.waiting} menunggu`, `${queue.waiting} waiting`) : null,
            ]
              .filter(Boolean)
              .join(", ")}
            {troubled > 0 && <span className="ink-soft font-medium">{t(` · termasuk ${troubled} printer`, ` · including ${troubled} ${troubled === 1 ? "printer" : "printers"}`)}</span>}
          </p>
        )}
        {queue.error && (
          <p className="till-notice mt-3" data-tone="warn">
            {queue.error} — {t("status di bawah mungkin tidak terbaru.", "status below may be outdated.")}
          </p>
        )}
        {tab === "recent" && recentFailed && recent && !queue.error && (
          <p className="till-notice mt-3" data-tone="warn">
            {t("Daftar ini belum bisa diperbarui, jadi mungkin tidak terbaru. Dicoba lagi otomatis.", "Could not refresh this list, so it may be outdated. Trying again automatically.")}
          </p>
        )}
        <PrinterDevices devices={queue.devices} />
        <div className="till-line mt-4" />
      </div>
      <div className="till-scroll flex-1 px-6 pb-6 sm:px-8">
          {rows === null ? (
            <p className="ink-soft mx-auto max-w-[22rem] py-16 text-center text-[16px] font-medium leading-relaxed">
              {tab === "recent" && recentFailed
                ? t("Daftar cetakan belum bisa dimuat. Dicoba lagi otomatis.", "Could not load the print jobs. Trying again automatically.")
                : t("Memuat…", "Loading…")}
            </p>
          ) : rows.length === 0 ? (
            <p className="ink-soft mx-auto max-w-[22rem] py-16 text-center text-[16px] font-medium leading-relaxed">
              {tab === "open"
                ? t("Tidak ada yang menunggu. Semua slip sudah tercetak atau ditarik.", "Nothing waiting. Every slip is printed or withdrawn.")
                : t("Belum ada cetakan.", "No print jobs yet.")}
            </p>
          ) : (
            <>
              {meanings.length > 0 && (
                <div className="till-notice mt-4 space-y-1.5 !font-medium">
                  {meanings.map((m) => (
                    <p key={m.status}>
                      <span className="font-bold">{printStatusMeta(m.status, lang).text}.</span> {m.text}
                    </p>
                  ))}
                </div>
              )}
              {tab === "open" && old.length > 1 && (
                <button type="button" onClick={() => setPutAway(old)} className="till-btn mt-4 w-full tabular-nums">
                  {t(`Singkirkan ${old.length} slip dari hari sebelumnya`, `Put away ${old.length} slips from earlier days`)}
                </button>
              )}
              {groups.map((g) => (
                <section key={g.key} className="pt-5">
                  <h3 className="text-[18px] font-bold leading-snug tracking-[-0.01em]">{g.heading}</h3>
                  <ul>
                    {g.jobs.map((j) => {
                      const st = printStatusMeta(j.status, lang);
                      return (
                        <PrintJobRow
                          key={j.id}
                          job={j}
                          title={
                            <>
                              {printKindLabel(j.kind, lang, j.moved)}
                              {j.copy_kind === "reprint" ? t(" · cetak ulang", " · reprint") : ""}
                            </>
                          }
                          meta={
                            <>
                              {printerLabel(j.printer, lang)} · {isEarlierDay(j.created_at, dayStart) ? `${shortDateLabel(new Date(j.created_at), undefined, lang)}, ` : ""}
                              {clockTime(j.created_at, lang)}
                              {j.attempts > 1 ? t(` · percobaan ke-${j.attempts}`, ` · attempt #${j.attempts}`) : ""}
                            </>
                          }
                          pill={
                            <span className={st.cls}>
                              {st.text}
                              {j.status === "printed" && j.confirmed_by_person ? t(" (dikonfirmasi)", " (confirmed)") : ""}
                            </span>
                          }
                          token={token}
                          onChanged={() => void queue.load()}
                          onBrowserPrint={onBrowserPrint}
                          onPreview={onPreview}
                        >
                          {j.error && (
                            <p className="pt-1 text-[14px] font-semibold" style={{ color: j.status === "pending" ? "var(--ink-soft)" : "var(--bad)" }}>
                              {translateApiError(j.error, lang)}
                            </p>
                          )}
                          {j.released && j.status !== "printed" && (
                            <p className="ink-soft pt-1 text-[14px] font-medium">{t("Akan dicetak dengan tanda TERLAMBAT.", "Will print marked LATE.")}</p>
                          )}
                        </PrintJobRow>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </>
          )}
      </div>
    </Sheet>
  );
}

/** One line per printer from what its bridge last reported. Nothing is shown
 *  until a bridge has reported at all, so a till without one looks as before. */
function PrinterDevices({ devices }: { devices: PrintDevice[] }) {
  const { lang, isEn, t } = useLang();
  if (devices.length === 0) return null;
  const states = isEn ? DEVICE_STATE_EN : DEVICE_STATE;
  return (
    <ul className="mt-3 space-y-1.5">
      {devices.map((d) => {
        const st = states[d.state];
        const color = d.silent ? "var(--warn)" : { good: "var(--good)", warn: "var(--warn)", bad: "var(--bad)", quiet: "var(--ink-soft)" }[st.tone];
        return (
          <li key={`${d.printer}:${d.device}`} className="flex flex-wrap items-baseline justify-between gap-x-3 text-[14.5px] font-medium">
            <span>
              <span className="font-semibold">{printerLabel(d.printer, lang)}</span>
              <span className="ink-faint"> · {d.device}</span>
            </span>
            <span className="font-semibold" style={{ color }}>
              {d.silent ? t(`Tidak melapor sejak ${clockTime(d.last_seen_at, lang)}`, `Silent since ${clockTime(d.last_seen_at, lang)}`) : st.text}
              {!d.silent && st.tone !== "good" && moreThanState(d) ? ` — ${moreThanState(d)}` : ""}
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
  const [meta, setMeta] = useState<{ printer: "front" | "kitchen"; kind?: string; kind_label?: string; order_label?: string; moved?: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  // Preview first; the job is only taken when the dialog is actually opened.
  useEffect(() => {
    api<{ document: PrintDoc; printer: "front" | "kitchen"; kind?: string; kind_label?: string; order_label?: string; moved?: boolean }>(`/pos/print-jobs/${jobId}`, { token })
      .then((j) => {
        setDoc(j.document);
        setMeta({ printer: j.printer, kind: j.kind ?? j.document.kind, kind_label: j.kind_label, order_label: j.order_label, moved: j.moved });
      })
      .catch((e: unknown) => setError(sayFailure(e, t("Slip tidak bisa diambil", "Could not load slip"))));
  }, [jobId, token, t]);

  async function openDialog() {
    setBusy(true);
    setError(null);
    try {
      await api(`/pos/print-jobs/${jobId}/browser`, { token, body: {} });
      window.print();
      setAsked(true);
    } catch (e: unknown) {
      setError(sayFailure(e, t("Slip tidak bisa diambil — coba lagi", "Could not load slip — try again")));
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
      setError(sayFailure(e, t("Belum tersimpan — coba lagi", "Not saved — try again")));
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

  const previewTitle = meta?.kind ? printKindLabel(meta.kind, lang, meta.moved) : meta?.kind_label ?? t("Lihat slip", "View slip");
  const orderSub = meta?.order_label ? localizeOrderLabel(meta.order_label, lang) : null;

  return (
    <Sheet
      z={65}
      className="slip-print-panel"
      onClose={() => !asked && onDone()}
      title={previewOnly ? previewTitle : t("Cetak manual lewat browser", "Manual browser print")}
      sub={
        <>
          {previewOnly && orderSub ? `${orderSub} · ` : ""}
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
        </>
      }
      footer={
        <div className="pb-7">
          {previewOnly ? (
            <button type="button" onClick={onDone} className="till-btn till-btn-lg w-full">
              {t("Tutup", "Close")}
            </button>
          ) : !asked ? (
            <div className="flex gap-3">
              <button type="button" onClick={onDone} className="till-btn till-btn-lg min-w-[7.5rem]" disabled={busy}>
                {t("Tutup", "Close")}
              </button>
              <button type="button" onClick={() => void openDialog()} disabled={!doc || busy} className="till-btn till-btn-lg flex-1" data-tone="primary">
                {t("Buka dialog cetak", "Open print dialog")}
              </button>
            </div>
          ) : (
            <>
              <p className="text-[18px] font-bold">{t("Apakah kertasnya keluar dengan benar?", "Did the paper print properly?")}</p>
              <div className="mt-3 flex gap-3">
                <button type="button" onClick={() => answer(false)} disabled={busy} className="till-btn till-btn-lg flex-1">
                  {t("Tidak keluar", "Did not print")}
                </button>
                <button type="button" onClick={() => answer(true)} disabled={busy} className="till-btn till-btn-lg flex-1" data-tone="primary">
                  {t("Ya, sudah tercetak", "Yes, printed")}
                </button>
              </div>
            </>
          )}
        </div>
      }
    >
      <style>{`@media print { body * { visibility: hidden; } #browser-slip, #browser-slip * { visibility: visible; } #browser-slip { position: absolute; left: 0; top: 0; width: 80mm; } .slip-print-panel, .slip-print-tray { max-height: none !important; overflow: visible !important; } }`}</style>
      {error && (
        <p className="till-notice mx-6 mb-3 sm:mx-8 print:hidden" data-tone="bad" role="alert">
          {error}
        </p>
      )}
      <div className="slip-print-tray till-scroll flex-1 bg-[color:var(--canvas)] px-4 py-5 print:bg-white print:p-0">
        {doc && (
          <div className="mx-auto w-fit print:m-0">
            <PrintDocument doc={doc} id="browser-slip" />
          </div>
        )}
      </div>
    </Sheet>
  );
}
