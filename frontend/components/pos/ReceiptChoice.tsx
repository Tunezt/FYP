"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { api, ApiError } from "@/lib/api";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { IconCheck, IconPrinter } from "@/components/icons";

type Choice = "paper" | "qr" | "whatsapp" | "none";
type ChoiceOut = { choice: Choice; receipt_code: string | null; web_path: string | null; whatsapp_link: string | null };

/** After payment the cashier asks the customer how they want the receipt
 *  (till-5b, decision 4): on paper, as a QR to scan, by WhatsApp, or not at
 *  all. The Bar/Dapur slips have already gone to the printers; nothing here
 *  holds up the kitchen. `title` and `amount` say which sale it is; `change`
 *  is the money to hand back, kept in view while the customer decides. */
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
  const { t } = useLang();
  const [busy, setBusy] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<{ kind: "qr" | "whatsapp"; url: string; image: string } | null>(null);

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

  // Escape is "Tidak perlu" only once nothing is on screen for the customer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && shown && onDone(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown, onDone]);

  return (
    <div className="sheet-scrim z-[75] items-center p-4" role="dialog" aria-modal="true" aria-labelledby="receipt-choice-title">
      <div className="glass-card w-full max-w-lg px-6 pb-6 pt-5">
        <div className="flex items-start gap-3">
          <span className="paid-check flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white" style={{ background: "var(--good)" }}>
            <IconCheck className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="ink-soft text-[13px] font-medium">
              {title} · {t("lunas", "paid")} {formatRupiah(amount)}
            </p>
            {change > 0 ? (
              <p className="text-[26px] font-semibold tabular-nums tracking-[-0.02em]">{t("Kembalian", "Change")} {formatRupiah(change)}</p>
            ) : (
              <p className="text-[22px] font-semibold tracking-[-0.02em]">{t("Pembayaran diterima", "Payment received")}</p>
            )}
          </div>
        </div>

        {shown ? (
          <div className="mt-5 text-center">
            <p className="text-[17px] font-semibold">
              {shown.kind === "qr"
                ? t("Minta pelanggan memindai kode ini", "Ask the customer to scan this code")
                : t("Pindai, lalu tekan kirim di WhatsApp", "Scan, then press send in WhatsApp")}
            </p>
            <p className="ink-soft mt-0.5 text-sm">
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
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={shown.image} alt={t("Kode QR struk", "Receipt QR code")} className="mx-auto mt-4 h-64 w-64 rounded-2xl bg-white p-3" />
            <button
              onClick={() =>
                onDone(
                  shown.kind === "qr"
                    ? t("Struk QR ditampilkan", "QR receipt shown")
                    : t("Struk WhatsApp ditampilkan", "WhatsApp receipt shown")
                )
              }
              className="btn-accent mt-5 w-full py-3.5 text-base"
            >
              {t("Selesai", "Done")}
            </button>
          </div>
        ) : (
          <>
            <p id="receipt-choice-title" className="mt-5 text-[17px] font-semibold">
              {t("Struknya mau bagaimana?", "How would they like the receipt?")}
            </p>
            <p className="ink-soft text-sm">
              {t("Slip dapur dan bar sudah dicetak. Tanyakan ke pelanggan.", "Kitchen and bar tickets are already printing. Ask the customer.")}
            </p>
            <div className="mt-4 grid grid-cols-2 gap-2.5">
              <ChoiceButton label={t("Kertas", "Paper")} sub={t("dicetak sekarang", "print now")} busy={busy === "paper"} disabled={busy !== null} onClick={() => void choose("paper")}>
                <IconPrinter className="h-5 w-5" />
              </ChoiceButton>
              <ChoiceButton label="QR" sub={t("pelanggan memindai", "customer scans")} busy={busy === "qr"} disabled={busy !== null} onClick={() => void choose("qr")} />
              <ChoiceButton
                label="WhatsApp"
                sub={whatsappLive ? t("dikirim ke WA pelanggan", "sent to customer WA") : t("Belum aktif", "Not enabled")}
                busy={busy === "whatsapp"}
                disabled={busy !== null || !whatsappLive}
                onClick={() => void choose("whatsapp")}
              />
              <ChoiceButton label={t("Tidak perlu", "No receipt")} sub={t("tanpa struk", "skip receipt")} busy={busy === "none"} disabled={busy !== null} onClick={() => void choose("none")} />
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
  );
}

function ChoiceButton({
  label,
  sub,
  busy,
  disabled,
  onClick,
  children,
}: {
  label: string;
  sub: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
  children?: React.ReactNode;
}) {
  const { t } = useLang();
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="choice-card flex min-h-[5rem] flex-col items-start justify-center gap-0.5 px-4 py-3 text-left disabled:cursor-not-allowed disabled:opacity-45"
    >
      <span className="flex items-center gap-2 text-[17px] font-semibold">
        {children}
        {busy ? t("Menyimpan…", "Saving…") : label}
      </span>
      <span className="ink-soft text-[13px]">{sub}</span>
    </button>
  );
}
