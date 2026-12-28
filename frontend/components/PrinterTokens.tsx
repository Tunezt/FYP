"use client";

import { useEffect, useState } from "react";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { cafeZone, useCafeClock } from "@/lib/cafe-clock";
import { isDemo } from "@/lib/demo";
import { useLang } from "@/lib/i18n";
import { SaveError, useSaveErrorText } from "@/components/SaveError";
import { CopyField, Plate } from "@/components/ui";
import { HelpTip } from "@/components/HelpTip";

type PrinterToken = { printer: "front" | "kitchen"; token: string; claim_path: string; result_path: string; expires_at?: string | null };
type PrintDevice = {
  printer: "front" | "kitchen";
  device: string;
  state: string;
  detail: string | null;
  last_seen_at: string;
  silent: boolean;
  test_state: string | null;
  test_detail: string | null;
  test_at: string | null;
};
type Routing = { bar: number; kitchen: number; none: number; unmapped: { id: string; name: string }[] };

const TEST_TEXT_ID: Record<string, { text: string; tone: "good" | "warn" | "bad" | "quiet" }> = {
  waiting: { text: "Menunggu bridge mengambilnya…", tone: "quiet" },
  printed: { text: "Tercetak — printer mengonfirmasi", tone: "good" },
  delivered: { text: "Terkirim ke printer (printer tidak bisa memastikan kertas keluar)", tone: "warn" },
  uncertain: { text: "Belum pasti tercetak — cek kertasnya", tone: "warn" },
  failed: { text: "Gagal", tone: "bad" },
  not_picked_up: { text: "Tidak diambil bridge — pastikan bridge jalan di tablet", tone: "bad" },
};
const TEST_TEXT_EN: Record<string, { text: string; tone: "good" | "warn" | "bad" | "quiet" }> = {
  waiting: { text: "Waiting for print bridge to pick up…", tone: "quiet" },
  printed: { text: "Printed — printer confirmed", tone: "good" },
  delivered: { text: "Sent to printer (printer cannot confirm paper output)", tone: "warn" },
  uncertain: { text: "Uncertain — check the paper tray", tone: "warn" },
  failed: { text: "Failed", tone: "bad" },
  not_picked_up: { text: "Not picked up — check that the bridge is running on the tablet", tone: "bad" },
};

const DEVICE_TEXT_ID: Record<string, string> = {
  ready: "siap",
  reachable: "tersambung (status tidak dibaca)",
  paper_low: "kertas hampir habis",
  paper_out: "kertas habis",
  cover_open: "tutup printer terbuka",
  offline: "printer tidak terjangkau",
  error: "error",
  unknown: "status tidak diketahui",
};
const DEVICE_TEXT_EN: Record<string, string> = {
  ready: "ready",
  reachable: "connected (status unreadable)",
  paper_low: "paper low",
  paper_out: "out of paper",
  cover_open: "printer cover open",
  offline: "printer unreachable",
  error: "error",
  unknown: "status unknown",
};

export function PrinterTokens() {
  const { isEn, t } = useLang();
  const printers: { id: PrinterToken["printer"]; name: string; what: string }[] = isEn
    ? [
        { id: "front", name: "Front printer", what: "customer receipts and bar tickets, on separate slips" },
        { id: "kitchen", name: "Kitchen printer", what: "kitchen tickets only" },
      ]
    : [
        { id: "front", name: "Printer depan", what: "struk pelanggan dan slip bar, sebagai kertas terpisah" },
        { id: "kitchen", name: "Printer dapur", what: "slip dapur saja" },
      ];
  const mutate = useOwnerMutation();
  const devices = useOwnerData<PrintDevice[]>("/api/printers/devices");
  const routing = useOwnerData<Routing>("/api/printers/routing");
  const [testing, setTesting] = useState<string | null>(null);
  const waiting = (printer: PrinterToken["printer"]) => latestTest(devices.data, printer)?.test_state === "waiting";

  // Ask again until the slip has an answer, each time only after the last list has arrived.
  const { loading, reload } = devices;
  const anyWaiting = waiting("front") || waiting("kitchen");
  useEffect(() => {
    if (!anyWaiting || loading) return;
    const next = setTimeout(reload, 1200);
    return () => clearTimeout(next);
  }, [anyWaiting, loading, reload]);

  async function printTest(printer: PrinterToken["printer"]) {
    setTesting(printer);
    setError(null);
    const before = latestTest(devices.data, printer)?.test_at ?? null;
    try {
      // The answer already has this press on it, waiting; the result of an earlier one is gone.
      const list = await mutate<PrintDevice[]>(`/api/printers/${printer}/test`, {});
      if (!isDemo()) devices.put(list);
    } catch (e) {
      setError({ at: printer, before, text: errorText(e, t("Tes cetak belum bisa dijalankan. Coba lagi.", "Could not start test print. Try again.")) });
      devices.reload();
    } finally {
      setTesting(null);
    }
  }

  async function assign(itemId: string, station: "bar" | "kitchen" | "none") {
    setError(null);
    try {
      await mutate(`/api/items/${itemId}`, { prep_station: station }, "PATCH");
      routing.reload();
    } catch (e) {
      setError({ at: itemId, text: errorText(e) });
    }
  }
  const [tokens, setTokens] = useState<Partial<Record<PrinterToken["printer"], PrinterToken>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  // `at` is the printer or the product whose button was pressed, `before` the
  // test the list had then: a newer one means that this press did arrive.
  const [error, setError] = useState<{ at: string; text: string; before?: string | null } | null>(null);
  const errorText = useSaveErrorText();
  const errorOf = (at: string) =>
    error?.at === at && (error.before === undefined || error.before === (latestTest(devices.data, at as PrinterToken["printer"])?.test_at ?? null)) ? error.text : null;

  async function issue(printer: PrinterToken["printer"]) {
    setError(null);
    if (isDemo()) {
      setError({
        at: printer,
        text: t(
          "Ini mode demo — token printer hanya bisa dibuat setelah masuk dengan nomor HP dan PIN pemilik.",
          "Demo mode — printer tokens can only be created after signing in with the owner phone and PIN."
        ),
      });
      return;
    }
    setBusy(printer);
    try {
      const tok = await mutate<PrinterToken>(`/api/printers/${printer}/token`, {});
      if (!tok?.token) {
        setError({ at: printer, text: t("Token belum diterima dari server — coba lagi.", "Token not received from server — please try again.") });
        return;
      }
      setTokens((prev) => ({ ...prev, [printer]: tok }));
    } catch (e) {
      setError({ at: printer, text: errorText(e, t("Token belum bisa dibuat. Coba lagi.", "Could not create token. Try again.")) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section>
      <h2 className="mb-2 flex items-center gap-2 section-title">
        {t("Printer", "Printers")}
        <HelpTip title={t("Printer", "Printers")}>
          {t(
            "Kasir tidak mengirim ke printer secara langsung. Setiap slip disimpan dulu di server, lalu program print bridge di jaringan kafe (laptop, HP Android dengan Termux, atau komputer kecil) mengambilnya dengan token di bawah dan mengirimnya ke printer. Kalau printer mati, slip tidak hilang dan penjualan tidak batal. Sebelum printer tersambung, kasir tetap bisa mencetak manual lewat browser.",
            "The till queues each slip on the server, and the local print bridge pulls jobs with the device token below. If a printer goes offline, slips stay queued and sales continue uninterrupted. Until a bridge is linked, staff can still print manually via the browser."
          )}
        </HelpTip>
      </h2>
      <Plate className="space-y-4 px-6 py-5">
        {printers.map((p) => (
          <div key={p.id} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold">{p.name}</p>
                <p className="ink-soft text-xs">
                  {t("Mencetak", "Prints")} {p.what}.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button onClick={() => void printTest(p.id)} disabled={testing !== null || waiting(p.id)} className="btn-quiet px-4 py-2 text-sm">
                  {testing === p.id || waiting(p.id) ? t("Mencetak tes…", "Printing test…") : t("Cetak tes", "Test print")}
                </button>
                <button onClick={() => issue(p.id)} disabled={busy !== null} className="btn-quiet px-4 py-2 text-sm">
                  {busy === p.id
                    ? t("Membuat…", "Creating…")
                    : tokens[p.id]
                      ? t("Buat ulang token", "Regenerate token")
                      : t("Buat token perangkat", "Create device token")}
                </button>
              </div>
            </div>
            <SaveError text={errorOf(p.id)} row className="!mt-3" />
            <BridgeSeen devices={(devices.data ?? []).filter((d) => d.printer === p.id)} loaded={devices.data !== null} />
            {testing !== p.id && <TestResult latest={latestTest(devices.data, p.id)} />}
            {tokens[p.id] && (
              <div className="space-y-1">
                <CopyField value={tokens[p.id]!.token} />
                <p className="ink-faint text-xs">
                  {t(
                    `Pasang di perangkat ${p.name.toLowerCase()} saja. Tidak ada masa berlaku: token ini terus dipakai sampai kamu menekan “Tablet hilang?” di bagian Layar kasir.`,
                    `Install on the ${p.name.toLowerCase()} bridge only. This token stays valid until you use “Lost tablet?” under POS terminal.`
                  )}
                </p>
              </div>
            )}
          </div>
        ))}
        <button onClick={devices.reload} className="btn-quiet px-3 py-1.5 text-xs">
          {t("Periksa status bridge lagi", "Refresh bridge status")}
        </button>
        <Routing routing={routing.data} onAssign={assign} errorOf={errorOf} />
      </Plate>
    </section>
  );
}

function BridgeSeen({ devices, loaded }: { devices: PrintDevice[]; loaded: boolean }) {
  const { isEn, t } = useLang();
  useCafeClock();
  const deviceText = isEn ? DEVICE_TEXT_EN : DEVICE_TEXT_ID;
  if (!loaded) return null;
  if (devices.length === 0) {
    return (
      <p className="ink-faint text-xs">
        {t("Belum ada print bridge yang melapor untuk printer ini.", "No print bridge has reported in for this printer yet.")}
      </p>
    );
  }
  return (
    <ul className="space-y-0.5">
      {devices.map((d) => (
        <li key={d.device} className="text-xs" style={{ color: d.silent || !["ready", "reachable"].includes(d.state) ? "var(--warn)" : "var(--ink-soft)" }}>
          Bridge {d.device}: {d.silent ? t("tidak melapor sejak", "silent since") : `${deviceText[d.state] ?? d.state} ·`}{" "}
          {new Date(d.last_seen_at).toLocaleString(isEn ? "en-GB" : "id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: cafeZone() })}
        </li>
      ))}
    </ul>
  );
}

const latestTest = (devices: PrintDevice[] | null, printer: PrinterToken["printer"]) =>
  (devices ?? []).filter((d) => d.printer === printer && d.test_state).sort((a, b) => (b.test_at ?? "").localeCompare(a.test_at ?? ""))[0];

function TestResult({ latest }: { latest: PrintDevice | undefined }) {
  const { isEn, t } = useLang();
  useCafeClock();
  const testText = isEn ? TEST_TEXT_EN : TEST_TEXT_ID;
  if (!latest || !latest.test_state) return null;
  const shown = testText[latest.test_state] ?? { text: latest.test_state, tone: "quiet" as const };
  const color = { good: "var(--good)", warn: "var(--warn)", bad: "var(--bad)", quiet: "var(--ink-soft)" }[shown.tone];
  return (
    <p className="text-xs" style={{ color }}>
      {t("Tes cetak", "Test print")}
      {latest.test_at && ` ${new Date(latest.test_at).toLocaleString(isEn ? "en-GB" : "id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: cafeZone() })}`}: {shown.text}
      {latest.test_detail && latest.test_state !== "printed" ? ` — ${latest.test_detail}` : ""}
    </p>
  );
}

function Routing({
  routing,
  onAssign,
  errorOf,
}: {
  routing: Routing | null;
  onAssign: (id: string, station: "bar" | "kitchen" | "none") => void;
  errorOf: (id: string) => string | null;
}) {
  const { t } = useLang();
  if (!routing) return null;
  return (
    <div className="space-y-2 border-t border-[color:var(--hairline)] pt-4">
      <div>
        <p className="text-sm font-semibold">{t("Tujuan cetak produk", "Item ticket routing")}</p>
        <p className="ink-soft text-xs">
          Bar {routing.bar} · {t("Dapur", "Kitchen")} {routing.kitchen} · {t("tanpa persiapan", "no prep")} {routing.none}.{" "}
          {t(
            "Tujuan diatur per produk (Stok → ubah), tidak pernah ditebak dari namanya.",
            "Stations are set per item under Inventory and never guessed from names."
          )}
        </p>
      </div>
      {routing.unmapped.length === 0 ? (
        <p className="text-xs" style={{ color: "var(--good)" }}>
          {t("Semua produk sudah punya tujuan.", "Every item has a prep station assigned.")}
        </p>
      ) : (
        <div className="space-y-1">
          <p className="text-xs" style={{ color: "var(--warn)" }}>
            {t(
              `${routing.unmapped.length} produk belum punya tujuan. Sementara ini slipnya keluar di printer depan dengan tanda “TUJUAN BELUM DIATUR”, jadi tidak ada yang hilang — tapi dapur tidak akan menerimanya.`,
              `${routing.unmapped.length} item(s) have no station yet. Their slips print at the front printer marked “STATION NOT SET” so nothing is lost, but the kitchen will not receive them.`
            )}
          </p>
          <ul className="space-y-1">
            {routing.unmapped.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm">{item.name}</span>
                {/* as high as the finger's area of its buttons, or that lies on the product below */}
                <span className="flex min-h-[44px] items-center gap-1 xl:min-h-0 xl:[@media(pointer:coarse)]:min-h-[44px]">
                  {(["bar", "kitchen", "none"] as const).map((station) => (
                    <button key={station} onClick={() => onAssign(item.id, station)} className="btn-quiet px-2.5 py-1 text-xs">
                      {station === "bar" ? "Bar" : station === "kitchen" ? t("Dapur", "Kitchen") : t("Tanpa persiapan", "No prep")}
                    </button>
                  ))}
                </span>
                <SaveError text={errorOf(item.id)} row className="mb-2 mt-1" />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
