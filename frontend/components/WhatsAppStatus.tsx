"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { cafeDay, cafeZone, useCafeClock } from "@/lib/cafe-clock";
import { useLang } from "@/lib/i18n";
import { SaveError, useSaveErrorText } from "@/components/SaveError";

type WhatsApp = {
  state: "connected" | "starting" | "reconnecting" | "replaced" | "needs_link" | "blocked" | "down" | "off";
  since: string | null;
  last_connected_at: string | null;
  pairing_code: string | null;
  pairing_code_at: string | null;
  can_link?: boolean; // absent on an older server, which refuses nobody
  link_setting?: string | null; // the server setting without which nobody can link
  link_setting_wrong?: string | null; // the same setting, but what it holds is no cafe there; absent on an older server
};

const QUIET_MS = 15 * 60_000; // an update or a short drop is over by then
const needsPerson = (w: WhatsApp) => w.state === "needs_link" || w.state === "blocked";
const canLink = (w: WhatsApp) => w.can_link !== false;
const isUp = (w: WhatsApp) => w.state === "connected" || w.state === "off";
const lasts = (w: WhatsApp) => !isUp(w) && (needsPerson(w) || (!!w.since && Date.now() - Date.parse(w.since) > QUIET_MS));

/** How the assistant's own WhatsApp is doing. `data` stays null on a server
 * that cannot tell yet: then nothing is said about it. */
export function useWhatsApp(path: string | null = "/api/whatsapp/status") {
  const { data, reload } = useOwnerData<WhatsApp>(path);
  const waiting = !!data?.pairing_code;
  const known = data !== null;
  useEffect(() => {
    if (!known) return;
    const timer = setInterval(() => {
      if (!document.hidden) reload();
    }, waiting ? 5_000 : 60_000);
    return () => clearInterval(timer);
  }, [known, waiting, reload]);
  return { data, reload };
}

function useSince() {
  const { isEn } = useLang();
  useCafeClock();
  return (iso: string | null) => {
    if (!iso) return "";
    const at = new Date(iso);
    const time = at.toLocaleTimeString(isEn ? "en-GB" : "id-ID", { hour: "2-digit", minute: "2-digit", timeZone: cafeZone() });
    if (cafeDay(at) === cafeDay()) return time;
    return `${at.toLocaleDateString(isEn ? "en-GB" : "id-ID", { day: "numeric", month: "short", timeZone: cafeZone() })} ${time}`;
  };
}

/** On every page of the dashboard, only while the assistant is really down:
 * the one place that does not need the WhatsApp that broke. */
export function WhatsAppNotice({ ready }: { ready: boolean }) {
  const { t } = useLang();
  const since = useSince();
  const pathname = usePathname();
  const { data: w } = useWhatsApp(ready ? "/api/whatsapp/status" : null);
  if (!w || !lasts(w) || pathname.startsWith("/settings")) return null;
  const text =
    w.state === "needs_link"
      ? t("Asisten WhatsApp terputus dan perlu disambungkan lagi.", "The WhatsApp assistant is disconnected and must be linked again.")
      : w.state === "blocked"
        ? t("WhatsApp menolak nomor asisten.", "WhatsApp refuses the assistant's number.")
        : !canLink(w)
          ? t("Asisten WhatsApp sedang terputus.", "The WhatsApp assistant is offline.")
          : t(`Asisten WhatsApp terputus sejak ${since(w.since)}, masih dicoba lagi sendiri.`, `The WhatsApp assistant has been offline since ${since(w.since)} and keeps retrying.`);
  return (
    <div className={`notice ${needsPerson(w) ? "notice-bad" : "notice-warn"} mb-6 flex flex-wrap items-center gap-x-3 gap-y-1`} role="status">
      <p className="min-w-0 flex-1 basis-56">
        <b className="font-semibold">{text}</b> {t("Kasir tetap jalan.", "The till keeps working.")}
      </p>
      <Link href="/settings#whatsapp" className="font-semibold underline decoration-1 underline-offset-[3px]">
        {w.state === "needs_link" ? t("Sambungkan", "Link it again") : t("Lihat", "See details")}
      </Link>
    </div>
  );
}

/** In Pengaturan: how it is doing, and the code that links it again. */
export function WhatsAppLink() {
  const { t } = useLang();
  const since = useSince();
  const mutate = useOwnerMutation();
  const errorText = useSaveErrorText();
  const { data, reload } = useWhatsApp();
  const [asked, setAsked] = useState<WhatsApp | null>(null);
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The next look at the server is newer than the answer to the button.
  useEffect(() => setAsked(null), [data]);

  const w = asked ?? data;
  if (!w) return null;

  async function askCode(force: boolean) {
    setBusy(true);
    setError(null);
    try {
      const answer = await mutate<WhatsApp>("/api/whatsapp/pair", { force });
      if (answer?.state) setAsked(answer);
      setSure(false);
      setTimeout(reload, 5_000);
    } catch (e) {
      setError(errorText(e, t("Kodenya belum bisa diminta. Coba lagi.", "Could not get a code. Try again.")));
    } finally {
      setBusy(false);
    }
  }

  const trying = w.state === "starting" || w.state === "reconnecting" || w.state === "replaced";
  const pill = isUp(w) ? (w.state === "off" ? "pill-quiet" : "pill-good") : needsPerson(w) ? "pill-bad" : "pill-warn";
  const label =
    w.state === "connected"
      ? t("Tersambung", "Connected")
      : w.state === "off"
        ? t("Belum dipasang", "Not set up")
        : trying
          ? t("Menyambung lagi…", "Reconnecting…")
          : w.state === "blocked"
            ? t("Ditolak", "Refused")
            : t("Terputus", "Disconnected");
  const line = {
    connected: t("Siap menjawab dan mengirim laporan malam.", "Ready to answer and to send the nightly summary."),
    off: t("Asisten belum disambungkan ke WhatsApp.", "The assistant is not connected to WhatsApp yet."),
    starting: t("Sedang menyambung.", "Connecting."),
    reconnecting: lasts(w)
      ? t("Sudah lama dicoba sendiri dan belum berhasil. Masih dicoba terus.", "It has been retrying for a while without success, and keeps trying.")
      : t("Terputus sebentar. Dicoba lagi sendiri, tidak perlu apa-apa.", "A short drop. It retries by itself, nothing to do."),
    replaced: t("Sambungannya sedang dipakai program lain. Dicoba lagi sendiri.", "Another program is using this connection. It retries by itself."),
    needs_link: t("WhatsApp memutus sambungannya. Asisten baru bisa menjawab setelah disambungkan lagi.", "WhatsApp ended the connection. The assistant answers again once it is linked."),
    blocked: t(
      "WhatsApp menolak nomor asisten. Buka WhatsApp di HP nomor itu dan ikuti petunjuknya. Setelah nomornya bisa dipakai, asisten menyambung sendiri.",
      "WhatsApp refuses the assistant's number. Open WhatsApp on that phone and follow its instructions. Once the number works, the assistant reconnects by itself."
    ),
    down: t(
      "Server WhatsApp tidak menjawab. Biasanya pulih sendiri. Kalau lebih dari 30 menit, nyalakan ulang layanan gateway di Railway.",
      "The WhatsApp server does not answer. It usually recovers by itself. After 30 minutes, restart the gateway service on Railway."
    ),
  }[w.state];
  // The number is shared by every business on this server, so most owners only hear whether it works.
  const offline = !canLink(w) && !isUp(w);

  return (
    <div className="group-card mb-6" data-whatsapp={w.state}>
      <div className="flex items-start gap-3" aria-live="polite">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">{t("Sambungan WhatsApp", "WhatsApp connection")}</p>
          <p className="ink-soft mt-0.5 max-w-[62ch] text-[13px]">
            {offline ? t("Asisten belum bisa menjawab. Pengelolanya yang menyambungkan lagi.", "The assistant cannot answer right now. Its administrator links it again.") : line}
          </p>
          {w.link_setting && (
            <p className="ink-soft mt-0.5 max-w-[62ch] text-[13px]">
              {t(
                `Belum bisa disambungkan dari halaman ini: isi setelan ${w.link_setting} di server (Railway).`,
                `It cannot be linked from this page yet: fill in the setting ${w.link_setting} on the server (Railway).`
              )}
            </p>
          )}
          {w.link_setting_wrong && (
            <p className="ink-soft mt-0.5 max-w-[62ch] text-[13px]">
              {t(
                `Belum bisa disambungkan dari halaman ini: ada isi setelan ${w.link_setting_wrong} di server (Railway) yang tidak cocok dengan kafe mana pun. Isi dengan nomor HP pemilik yang dipakai masuk.`,
                `It cannot be linked from this page yet: the setting ${w.link_setting_wrong} on the server (Railway) holds something that matches no cafe. Fill in the owner's login phone number.`
              )}
            </p>
          )}
          {!isUp(w) && w.since && (
            <p className="ink-faint mt-0.5 text-xs">
              {t(`Sejak ${since(w.since)}. Kasir, dapur dan dasbor tetap jalan.`, `Since ${since(w.since)}. The till, kitchen and dashboard keep working.`)}
            </p>
          )}
        </div>
        <span className={`${pill} shrink-0 gap-1`}>
          <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
          {label}
        </span>
      </div>

      {canLink(w) && w.state === "needs_link" && (
        <div className="mt-4 pt-4" style={{ borderTop: "1px solid var(--hairline)" }}>
          <ol className="ink-soft max-w-[62ch] list-decimal space-y-1.5 pl-5 text-[13px]">
            <li>{t("Siapkan HP yang nomor WhatsApp-nya dipakai asisten.", "Have the phone with the assistant's WhatsApp number at hand.")}</li>
            <li>{t("Tekan Minta kode.", "Press Get a code.")}</li>
            <li>
              {t(
                "Di HP itu: WhatsApp, Perangkat tertaut, Tautkan perangkat, Tautkan dengan nomor telepon. Ketik kodenya.",
                "On that phone: WhatsApp, Linked devices, Link a device, Link with phone number instead. Type the code."
              )}
            </li>
          </ol>
          {w.pairing_code && (
            <div className="surface-inset mt-4 rounded-2xl px-4 py-3" role="status">
              <p className="font-mono text-2xl font-semibold tracking-[0.08em]">{w.pairing_code}</p>
              <p className="ink-faint mt-0.5 text-xs">
                {t("Berlaku sekitar 2 menit. Halaman ini berubah sendiri begitu tersambung.", "Valid for about 2 minutes. This page updates once it is linked.")}
              </p>
            </div>
          )}
          <button type="button" onClick={() => askCode(false)} disabled={busy || !!w.pairing_code} className="btn-accent mt-4 px-5 py-2.5 text-sm">
            {busy ? t("Meminta kode…", "Getting a code…") : t("Minta kode", "Get a code")}
          </button>
        </div>
      )}

      {canLink(w) && trying && lasts(w) && (
        <div className="mt-4 pt-4" style={{ borderTop: "1px solid var(--hairline)" }}>
          {sure ? (
            <>
              <p className="ink-soft max-w-[62ch] text-[13px]">
                {t(
                  "Sambungan lama dibuang dan asisten perlu ditautkan lagi. Lanjut hanya kalau HP nomor asisten ada di tanganmu.",
                  "The old connection is dropped and the assistant must be linked again. Continue only with the assistant's phone in your hand."
                )}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => askCode(true)} disabled={busy} className="btn-accent px-5 py-2.5 text-sm">
                  {busy ? t("Meminta kode…", "Getting a code…") : t("Buang dan minta kode", "Drop it and get a code")}
                </button>
                <button type="button" onClick={() => setSure(false)} disabled={busy} className="chip-btn">
                  {t("Tidak jadi", "Cancel")}
                </button>
              </div>
            </>
          ) : (
            <button type="button" onClick={() => setSure(true)} className="chip-btn">
              {t("Sambungkan ulang dari awal", "Link again from scratch")}
            </button>
          )}
        </div>
      )}
      <SaveError text={error} className="mt-3" />
    </div>
  );
}
