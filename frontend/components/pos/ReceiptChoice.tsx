"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { api, ApiError } from "@/lib/api";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { IconChat, IconCheck, IconChevronLeft, IconClose, IconPrinter } from "@/components/icons";
import { changeBreakdown } from "@/components/pos/posMoney";

type Choice = "paper" | "qr" | "whatsapp" | "none";
type ChoiceOut = { choice: Choice; receipt_code: string | null; web_path: string | null; whatsapp_link: string | null };

function IconQr({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.2" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2" />
      <path d="M14 14h2v2h-2zM18 14h2M14 18h2M18 18h2v2h-2z" />
    </svg>
  );
}

/** After payment the cashier asks the customer how they want the receipt
 *  (till-5b, decision 4): on paper, as a QR to scan, by WhatsApp, or not at
 *  all. The Bar/Dapur slips have already gone to the printers; nothing here
 *  holds up the kitchen. */
export function ReceiptChoiceSheet({
  orderId,
  token,
  title,
  amount,
  change,
  whatsappLive,
  onDone,
}: {
  orderId: string;
  token: string | null;
  title: string;
  amount: string;
  change: number;
  whatsappLive: boolean;
  onDone: (message: string | null) => void;
}) {
  const { lang, t } = useLang();
  const [busy, setBusy] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<{ kind: "qr" | "whatsapp"; url: string; image: string } | null>(null);

  const parts = change > 0 ? changeBreakdown(change, lang) : [];

  async function choose(choice: Choice) {
    setBusy(choice);
    setError(null);
    try {
      const out = await api<ChoiceOut>(`/pos/orders/${orderId}/receipt-choice`, { token, body: { choice } });
      if (choice === "paper") return onDone(t("Struk masuk antrean cetak", "Receipt queued for printing"));
      if (choice === "none") return onDone(null);
      const url = choice === "qr" ? `${window.location.origin}${out.web_path}` : out.whatsapp_link ?? "";
      const image = await QRCode.toDataURL(url, { width: 560, margin: 1, errorCorrectionLevel: "M" });
      setShown({ kind: choice, url, image });
    } catch (e: unknown) {
      setError(e instanceof ApiError ? e.detail : t("Belum tersimpan — periksa koneksi, lalu coba lagi.", "Not saved — check connection and try again."));
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && shown && onDone(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown, onDone]);

  return (
    <div className="sheet-scrim z-[75] items-center p-4" role="dialog" aria-modal="true" aria-labelledby="receipt-choice-title">
      <div className="glass-card pos-pane w-full max-w-[33rem] overflow-hidden">
        {/* High-contrast settlement band — readable from arm's length while counting change. */}
        <div
          className="px-6 py-5"
          style={{ background: "var(--good-bg)", borderBottom: "1px solid var(--hairline)" }}
        >
          <div className="flex items-start gap-3.5">
            <span className="paid-check mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white" style={{ background: "var(--good)" }}>
              <IconCheck className="h-6 w-6" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-semibold" style={{ color: "var(--good)" }}>
                {title} · {t("Lunas", "Paid")} {formatRupiah(amount)}
              </p>
              {change > 0 ? (
                <>
                  <p className="mt-0.5 text-[32px] font-semibold leading-tight tabular-nums tracking-[-0.025em] text-[color:var(--ink)]">
                    {t("Kembalian", "Change")} {formatRupiah(change)}
                  </p>
                  {parts.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5" aria-label={t("Pecahan kembalian", "Suggested change breakdown")}>
                      {parts.map((p, i) => (
                        <span
                          key={i}
                          className="inline-flex items-center rounded-md px-2 py-0.5 text-[12px] font-semibold tabular-nums"
                          style={{
                            background: p.token ? `var(--idr-${p.token}-bg)` : "var(--surface)",
                            color: p.token ? `var(--idr-${p.token}-fg)` : "var(--ink)",
                            boxShadow: `inset 0 0 0 1px ${p.token ? `var(--idr-${p.token}-bd)` : "var(--border)"}`,
                          }}
                        >
                          {p.count}× {p.label}
                        </span>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p className="mt-0.5 text-[24px] font-semibold leading-tight tracking-[-0.02em] text-[color:var(--ink)]">
                  {t("Pembayaran diterima", "Payment received")}
                </p>
              )}
            </div>
          </div>
        </div>

        <div className="px-6 pb-6 pt-5">
          {shown ? (
            <div className="text-center">
              <p id="receipt-choice-title" className="text-[18px] font-semibold tracking-[-0.015em]">
                {shown.kind === "qr"
                  ? t("Minta pelanggan memindai kode ini", "Ask the customer to scan this code")
                  : t("Pindai, lalu tekan kirim di WhatsApp", "Scan, then press send in WhatsApp")}
              </p>
              <p className="ink-soft mt-1 text-sm">
                {shown.kind === "qr"
                  ? t(
                      "Struknya terbuka di HP pelanggan — tanpa aplikasi, tanpa nomor HP.",
                      "Opens the receipt on the customer's phone — no app or phone number needed."
                    )
                  : t(
                      "WhatsApp terbuka dengan pesan STRUK sudah terisi; struk dibalas otomatis.",
                      "WhatsApp opens with the receipt message pre-filled and replies automatically."
                    )}
              </p>
              <div className="mx-auto mt-4 inline-block rounded-2xl border border-[color:var(--border)] bg-white p-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={shown.image} alt={t("Kode QR struk", "Receipt QR code")} className="h-56 w-56" />
              </div>
              <div className="mt-5 flex gap-2.5">
                <button
                  type="button"
                  onClick={() => setShown(null)}
                  className="btn-quiet min-h-[3.25rem] gap-1.5 px-4 text-sm"
                >
                  <IconChevronLeft className="h-4 w-4" />
                  {t("Pilih cara lain", "Other option")}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onDone(
                      shown.kind === "qr"
                        ? t("Struk QR ditampilkan", "QR receipt shown")
                        : t("Struk WhatsApp ditampilkan", "WhatsApp receipt shown")
                    )
                  }
                  className="btn-accent min-h-[3.25rem] flex-1 text-base"
                >
                  {t("Selesai", "Done")}
                </button>
              </div>
            </div>
          ) : (
            <>
              <h2 id="receipt-choice-title" className="text-[18px] font-semibold tracking-[-0.015em]">
                {t("Struknya mau bagaimana?", "How would they like the receipt?")}
              </h2>
              <p className="ink-soft mt-0.5 text-sm">
                {t("Slip dapur dan bar sudah dicetak. Tanyakan ke pelanggan.", "Kitchen and bar tickets are already printing. Ask the customer.")}
              </p>
              <div className="mt-4 grid grid-cols-2 gap-2.5">
                <ChoiceButton
                  label={t("Kertas", "Paper")}
                  sub={t("Dicetak sekarang", "Print now")}
                  busy={busy === "paper"}
                  disabled={busy !== null}
                  onClick={() => void choose("paper")}
                  icon={<IconPrinter className="h-5 w-5" />}
                />
                <ChoiceButton
                  label="QR"
                  sub={t("Pelanggan memindai", "Customer scans")}
                  busy={busy === "qr"}
                  disabled={busy !== null}
                  onClick={() => void choose("qr")}
                  icon={<IconQr className="h-5 w-5" />}
                />
                <ChoiceButton
                  label="WhatsApp"
                  sub={whatsappLive ? t("Dikirim ke WA pelanggan", "Send to customer WA") : t("Belum aktif", "Not enabled")}
                  busy={busy === "whatsapp"}
                  disabled={busy !== null || !whatsappLive}
                  onClick={() => void choose("whatsapp")}
                  icon={<IconChat className="h-5 w-5" />}
                />
                <ChoiceButton
                  label={t("Tidak perlu", "No receipt")}
                  sub={t("Lanjut pesanan baru", "Skip receipt")}
                  busy={busy === "none"}
                  disabled={busy !== null}
                  onClick={() => void choose("none")}
                  icon={<IconClose className="h-5 w-5" />}
                />
              </div>
              {error && (
                <p role="alert" className="notice notice-bad mt-3">
                  {error}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ChoiceButton({
  label,
  sub,
  busy,
  disabled,
  onClick,
  icon,
}: {
  label: string;
  sub: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
  icon: React.ReactNode;
}) {
  const { t } = useLang();
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="choice-card flex min-h-[5.5rem] items-center gap-3.5 rounded-2xl px-4 py-3 text-left disabled:cursor-not-allowed disabled:opacity-45"
    >
      <span
        className="surface-inset flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-[color:var(--ink)]"
        style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[16.5px] font-semibold leading-snug">{busy ? t("Menyimpan…", "Saving…") : label}</span>
        <span className="ink-soft block truncate text-[12.5px] font-normal">{sub}</span>
      </span>
    </button>
  );
}
