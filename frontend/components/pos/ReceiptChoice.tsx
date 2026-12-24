"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { api, ApiError } from "@/lib/api";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { IconChat, IconCheck, IconPrinter } from "@/components/icons";
import { BigFigure, Hint, IconQr, StepHeader } from "@/components/pos/parts";
import { Arriving } from "@/components/taps";
import { changeBreakdown } from "@/components/pos/posMoney";

type Choice = "paper" | "qr" | "whatsapp" | "none";
type ChoiceOut = { choice: Choice; receipt_code: string | null; web_path: string | null; whatsapp_link: string | null };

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
  points = 0,
  slips = "all",
  justPaid = true,
  whatsappLive,
  businessName,
  staffName,
  onDone,
}: {
  orderId: string;
  token: string | null;
  title: string;
  amount: string;
  change: number;
  /** Rupiah of this bill that was paid with loyalty points. */
  points?: number;
  /** Which Bar/Dapur slips this payment sent: every one, only the last items of
   *  a table's bill, or none because all of them went out before. */
  slips?: "all" | "new" | "before";
  /** False when an earlier sale's receipt is asked for again from the history. */
  justPaid?: boolean;
  whatsappLive: boolean;
  businessName?: string;
  staffName?: string;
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
    <Arriving step={shown?.kind} className="till till-full till-fade z-[75]" role="dialog" aria-modal="true" aria-labelledby="receipt-choice-title">
      <StepHeader businessName={businessName} staffName={staffName} title={shown ? (shown.kind === "qr" ? t("Struk QR", "QR receipt") : t("Struk WhatsApp", "WhatsApp receipt")) : justPaid ? t("Lunas", "Paid") : t("Struk", "Receipt")} />
      <div className="till-body max-lg:!block max-lg:overflow-y-auto">
        {shown ? (
          <div className="till-scroll flex flex-col items-center px-6 py-6">
            <div className="my-auto text-center">
              <div className="mx-auto w-fit rounded-[1.75rem] bg-white p-7">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={shown.image} alt={t("Kode QR struk", "Receipt QR code")} className="h-[min(24rem,44dvh)] w-[min(24rem,44dvh)]" />
              </div>
              <p className="mt-7 text-[28px] font-bold leading-tight tracking-[-0.025em]">
                {shown.kind === "qr"
                  ? t("Minta pelanggan memindai kode ini", "Ask the customer to scan this code")
                  : t("Pindai, lalu tekan kirim di WhatsApp", "Scan, then press send in WhatsApp")}
              </p>
              <p className="ink-soft mt-2 text-[17px] font-medium">
                {shown.kind === "qr"
                  ? t("Struknya terbuka di HP pelanggan, tanpa aplikasi, tanpa nomor HP.", "Opens the receipt on the customer's phone, no app or phone number needed.")
                  : t(
                      "WhatsApp terbuka dengan pesan STRUK sudah terisi; struk dibalas otomatis.",
                      "WhatsApp opens with the receipt message pre-filled and replies automatically."
                    )}
              </p>
            </div>
          </div>
        ) : (
          <div className="till-scroll till-pad max-lg:!overflow-visible flex flex-col pb-10 pt-9">
            <div className="flex items-center gap-4">
              <span className="till-paid-disc">
                <IconCheck className="h-8 w-8" />
              </span>
              <div className="min-w-0">
                <p className="text-[28px] font-bold leading-tight tracking-[-0.025em]">{justPaid ? t("Pembayaran diterima", "Payment received") : title}</p>
                <p className="ink-soft mt-0.5 text-[17px] font-medium tabular-nums">
                  {justPaid ? `${title} · ` : ""}
                  {t("Lunas", "Paid")} {formatRupiah(amount)}
                  {points > 0 && change > 0 ? t(` · ${formatRupiah(points)} pakai poin`, ` · ${formatRupiah(points)} in points`) : ""}
                </p>
              </div>
            </div>
            <div className="my-auto py-8" role="status">
              {change > 0 ? (
                <>
                  <p className="text-[20px] font-semibold tracking-[-0.01em]">{t("Kembalian", "Change")}</p>
                  <BigFigure className="mt-3" max={5.25} text={formatRupiah(change)} />
                  <p className="ink-soft mt-6 text-[17px] font-medium">{t("Serahkan ke pelanggan, lalu tanyakan struknya.", "Hand it over, then ask about the receipt.")}</p>
                  {parts.length > 0 && (
                    <p className="mt-1.5 text-[17px] font-semibold tabular-nums" aria-label={t("Pecahan kembalian", "Suggested change breakdown")}>
                      {parts.map((p) => `${p.count}× ${p.label}`).join("  +  ")}
                    </p>
                  )}
                </>
              ) : justPaid ? (
                <>
                  <p className="text-[clamp(2.25rem,3.6vw,2.875rem)] font-bold leading-[1.1] tracking-[-0.03em]">{t("Tidak ada kembalian", "No change due")}</p>
                  <p className="ink-soft mt-3 text-[17px] font-medium tabular-nums">{
                    points <= 0
                      ? t(`Tagihan ${formatRupiah(amount)} sudah pas.`, `The ${formatRupiah(amount)} bill is settled.`)
                      : points >= Number(amount)
                        ? t(`Tagihan ${formatRupiah(amount)} dibayar pakai poin.`, `The ${formatRupiah(amount)} bill was paid with points.`)
                        : t(
                            `Tagihan ${formatRupiah(amount)}: ${formatRupiah(points)} pakai poin, sisanya ${formatRupiah(Number(amount) - points)} sudah pas.`,
                            `${formatRupiah(amount)} bill: ${formatRupiah(points)} in points, the other ${formatRupiah(Number(amount) - points)} is settled.`
                          )
                  }</p>
                </>
              ) : (
                <BigFigure max={5.25} text={formatRupiah(amount)} />
              )}
            </div>
          </div>
        )}

        <aside className="till-side">
          <div className="till-scroll till-pad flex-1 pb-4 pt-7">
            <h2 id="receipt-choice-title" className="text-[26px] font-bold leading-tight tracking-[-0.025em]">
              {shown ? (shown.kind === "qr" ? t("Struk QR", "QR receipt") : t("Struk WhatsApp", "WhatsApp receipt")) : t("Struknya mau bagaimana?", "How would they like the receipt?")}
            </h2>
            <p className="ink-soft mt-2 text-[16px] font-medium leading-relaxed">
              {shown
                ? t("Sudah lunas. Biarkan kode terbuka sampai pelanggan selesai memindai.", "Already paid. Keep the code open until the customer has scanned it.")
                : justPaid
                  ? slips === "all"
                    ? t("Slip dapur dan bar dikirim ke printer. Tanyakan ke pelanggan.", "Kitchen and bar slips sent to the printer. Ask the customer.")
                    : slips === "new"
                      ? t("Slip item yang baru dikirim ke printer. Tanyakan ke pelanggan.", "Slips for the new items sent to the printer. Ask the customer.")
                      : t("Slip dapur dan bar sudah keluar dari tadi. Tanyakan ke pelanggan.", "Kitchen and bar slips went out earlier. Ask the customer.")
                  : t("Pilih cara memberi struk lagi ke pelanggan.", "Choose how to give the customer their receipt again.")}
            </p>
            {!shown && (
              <div className="mt-6 space-y-3.5">
                <ChoiceButton
                  label={t("Kertas", "Paper")}
                  sub={t("dicetak sekarang", "print now")}
                  busy={busy === "paper"}
                  disabled={busy !== null}
                  onClick={() => void choose("paper")}
                  icon={<IconPrinter className="h-7 w-7" />}
                />
                <ChoiceButton
                  label="QR"
                  sub={t("pelanggan memindai", "customer scans")}
                  busy={busy === "qr"}
                  disabled={busy !== null}
                  onClick={() => void choose("qr")}
                  icon={<IconQr className="h-8 w-8" />}
                />
                <ChoiceButton
                  label="WhatsApp"
                  sub={whatsappLive ? t("dikirim ke WA pelanggan", "send to customer WA") : t("belum aktif", "not enabled")}
                  busy={busy === "whatsapp"}
                  disabled={busy !== null || !whatsappLive}
                  off={!whatsappLive}
                  onClick={() => void choose("whatsapp")}
                  icon={<IconChat className="h-7 w-7" />}
                />
              </div>
            )}
            {error && (
              <p role="alert" className="till-notice mt-4" data-tone="bad">
                {error}
              </p>
            )}
          </div>
          <div className="till-pad flex-none pb-2.5">
            {shown ? (
              <>
                <button type="button" onClick={() => setShown(null)} className="till-btn till-btn-lg mb-2.5 w-full">
                  {t("Pilih cara lain", "Other option")}
                </button>
                <button
                  type="button"
                  onClick={() => onDone(shown.kind === "qr" ? t("Struk QR ditampilkan", "QR receipt shown") : t("Struk WhatsApp ditampilkan", "WhatsApp receipt shown"))}
                  className="till-btn till-btn-lg w-full"
                  data-tone="primary"
                >
                  {t("Selesai", "Done")}
                </button>
                <Hint missing={null}>{justPaid ? t("Langsung ke pesanan berikutnya", "Straight to the next order") : null}</Hint>
              </>
            ) : (
              <>
                <button type="button" onClick={() => void choose("none")} disabled={busy !== null} className="till-btn till-btn-lg w-full" data-tone="primary">
                  {busy === "none" ? t("Menyimpan…", "Saving…") : t("Tidak perlu", "No receipt")}
                </button>
                <Hint missing={null}>{justPaid ? t("Tanpa struk, langsung ke pesanan berikutnya", "Skip the receipt, straight to the next order") : t("Kembali ke riwayat", "Back to transactions")}</Hint>
              </>
            )}
          </div>
        </aside>
      </div>
    </Arriving>
  );
}

function ChoiceButton({
  label,
  sub,
  busy,
  disabled,
  off = false,
  onClick,
  icon,
}: {
  label: string;
  sub: string;
  busy: boolean;
  disabled: boolean;
  /** This café has not switched it on: outlined, so it does not look tappable. */
  off?: boolean;
  onClick: () => void;
  icon: React.ReactNode;
}) {
  const { t } = useLang();
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`till-btn !min-h-[6.875rem] w-full !justify-between !rounded-[1.25rem] !px-6 !text-left ${off ? "!bg-transparent shadow-[inset_0_0_0_1px_var(--border)]" : ""}`}
    >
      <span>
        <span className="block text-[23px] font-bold leading-tight tracking-[-0.02em]">{busy ? t("Menyimpan…", "Saving…") : label}</span>
        <span className="ink-soft mt-1 block text-[16px] font-medium">{sub}</span>
      </span>
      {!off && icon}
    </button>
  );
}
