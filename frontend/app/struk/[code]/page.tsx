"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import QRCode from "qrcode";
import { api, ApiError, askEarly } from "@/lib/api";
import { setCafeClock } from "@/lib/cafe-clock";
import { copyText } from "@/lib/copy";
import { fullDateLabel, timeLabel } from "@/lib/dates";
import { formatQty, formatRupiah } from "@/lib/format";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { orderHeading, paymentLabel, serviceDateLabel, taxLineLabel } from "@/lib/pos";
import { bareTable } from "@/lib/table-name";
import { orderTypeLabel, type OrderType } from "@/lib/types";
import type { Receipt } from "@/components/pos/Receipts";
import { Wordmark } from "@/components/Wordmark";
import {
  IconAlert,
  IconCheck,
  IconCopy,
  IconLeaf,
  IconPrinter,
  IconTag,
  IconUpload,
} from "@/components/icons";

function IconQrCode({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <rect x="4" y="4" width="6" height="6" rx="1" />
      <rect x="14" y="4" width="6" height="6" rx="1" />
      <rect x="4" y="14" width="6" height="6" rx="1" />
      <path d="M14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z" />
    </svg>
  );
}

/** Extract unique customer-safe reversal reasons from negative reversing lines. */
function reversalReasonsOf(lines: Receipt["lines"]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    if (Number(line.quantity) >= 0 || !line.notes) continue;
    const cleaned = line.notes.replace(/^(?:void|refund)\s+(?:oleh|by)\s+[^:]+:\s*/i, "").trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/** The receipt a customer opens by scanning the QR the till showed (till-5b,
 *  decision 4). No login: the unguessable code in the address is the key. The
 *  same content as the paper receipt, laid out for a phone. */
export default function ReceiptPage() {
  const { lang, syncLang, t } = useLang();
  const { code } = useParams<{ code: string }>();
  askEarly(`/public/struk/${encodeURIComponent(code)}`);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [shared, setShared] = useState<"copied" | "refused" | null>(null);
  const [refCopied, setRefCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [qrSrc, setQrSrc] = useState<string | null>(null);
  const qrRef = useRef<HTMLDivElement>(null);

  const loadReceipt = useCallback(() => {
    setLoading(true);
    setError(null);
    api<Receipt>(`/public/struk/${encodeURIComponent(code)}`)
      .then((data) => {
        syncLang(data.language_preference);
        setCafeClock(data);
        const en = normalizeLang(data.language_preference) === "en";
        document.title = en ? `${data.business_name} Receipt` : `Struk ${data.business_name}`;
        setReceipt(data);
      })
      .catch((e: unknown) => {
        setReceipt(null);
        setError(
          e instanceof ApiError
            ? e.detail
            : getActiveLang() === "en"
              ? "Could not load receipt — check your connection and try again."
              : "Struk belum bisa dimuat — periksa koneksi, lalu coba lagi."
        );
      })
      .finally(() => setLoading(false));
  }, [code, syncLang]);

  useEffect(() => {
    loadReceipt();
  }, [loadReceipt]);

  useEffect(() => {
    if (!showQr || qrSrc) return;
    QRCode.toDataURL(window.location.href, { width: 420, margin: 1, errorCorrectionLevel: "M" })
      .then(setQrSrc)
      .catch(() => setQrSrc(null));
  }, [showQr, qrSrc]);

  useEffect(() => {
    if (!showQr || !qrSrc) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    qrRef.current?.scrollIntoView({ block: "nearest", behavior: still ? "auto" : "smooth" });
  }, [showQr, qrSrc]);

  /** Keep the receipt: the phone's own share sheet (WhatsApp, saved notes,
   *  a chat with oneself), or, where there is none, the link copied. */
  async function keep(title: string) {
    const url = window.location.href;
    const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> };
    if (nav.share) {
      try {
        await nav.share({ title, url });
        return;
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") return;
      }
    }
    if (!(await copyText(url))) return setShared("refused");
    setShared("copied");
    window.setTimeout(() => setShared(null), 2200);
  }

  async function copyRef(number: string) {
    if (!(await copyText(number))) return setShared("refused");
    setRefCopied(true);
    window.setTimeout(() => setRefCopied(false), 1800);
  }

  if (error) {
    return (
      <main className="struk-main gm-root flex items-center justify-center px-6 py-10">
        <div className="w-full max-w-sm text-center">
          <Wordmark className="mx-auto w-[156px]" />
          <h1 className="mt-8 text-[24px] font-[720] leading-[30px] tracking-[-0.025em]">
            {t("Struk tidak bisa dibuka", "Receipt unavailable")}
          </h1>
          <p className="mt-2 text-[15px] font-medium leading-[21px] text-[#555860] [text-wrap:balance]">{error}</p>
          <ul className="mt-5 space-y-1.5 border-t border-[#d9dbe0] pt-5 text-[14px] font-medium leading-[19px] text-[#555860] [text-wrap:balance]">
            <li>{t("Pastikan tautan struk terbuka lengkap, tidak terpotong.", "Make sure the full receipt link was opened without being cut off.")}</li>
            <li>{t("Atau minta kasir menampilkan ulang kode QR struk.", "Or ask the cashier to display the receipt QR code again.")}</li>
          </ul>
          <button type="button" onClick={loadReceipt} className="gm-cta gm-press mt-6">
            {t("Coba lagi", "Try again")}
          </button>
        </div>
      </main>
    );
  }

  if (loading || !receipt) {
    return (
      <main className="struk-main gm-root" role="status">
        <span className="sr-only">{t("Membuka struk…", "Opening receipt…")}</span>
        <div className="struk-paper" aria-hidden>
          <div className="gm-sheet struk-sheet">
            <div className="gm-bone mx-auto h-9 w-[172px]" />
            <div className="gm-bone mx-auto mt-3 h-4 w-60 !rounded-full" />
            <div className="gm-bone mx-auto mt-16 h-8 w-32" />
            <div className="gm-bone mx-auto mt-3 h-4 w-48 !rounded-full" />
            <div className="gm-bone mt-8 h-5 !rounded-full" />
            <div className="gm-bone mt-4 h-5 !rounded-full" />
            <div className="gm-bone mt-4 h-5 w-2/3 !rounded-full" />
          </div>
        </div>
      </main>
    );
  }

  const r = receipt;
  const activeLang = normalizeLang(r.language_preference ?? lang);
  const en = activeLang === "en";
  const whenDate = fullDateLabel(new Date(r.sold_at), undefined, activeLang);
  const whenTime = timeLabel(new Date(r.sold_at), undefined, activeLang);
  const head = orderHeading(r, activeLang);
  // The paper shouts the table for the kitchen; on a phone it is just a line.
  const tableOnly = bareTable(r.table_label);
  const calmHead =
    r.order_type === "dine_in" && tableOnly
      ? `${en ? "Table" : "Meja"} ${tableOnly}`
      : `${en ? "Order" : "Pesanan"} ${r.order_no}`;
  const contact = [r.business_phone, r.business_instagram ? `IG ${r.business_instagram}` : null].filter(Boolean).join(" · ");

  const positiveLines = r.lines.filter((l) => Number(l.quantity) > 0);
  const totalItems = positiveLines.reduce((sum, l) => sum + Number(l.quantity), 0);
  const totalItemsLabel = `${formatQty(totalItems, activeLang)} ${en ? (totalItems === 1 ? "item" : "items") : "item"}`;

  const discountTotal = Number(r.discount_total);
  const promoTotal = Number(r.promo_total);
  const voucherTotal = Number(r.voucher_total);
  const totalSavings = discountTotal + promoTotal + voucherTotal;

  type ExtraRow = { key: string; label: string; sub?: string; value: string; tone?: "good" };
  const extras: ExtraRow[] = [];
  if (discountTotal > 0) {
    extras.push({ key: "discount", label: t("Diskon", "Discount"), value: `− ${formatRupiah(discountTotal, activeLang)}`, tone: "good" });
  }
  if (promoTotal > 0) {
    extras.push({
      key: "promo",
      label: "Promo",
      sub: r.promo_names.length ? r.promo_names.join(", ") : undefined,
      value: `− ${formatRupiah(promoTotal, activeLang)}`,
      tone: "good",
    });
  }
  if (voucherTotal > 0) {
    extras.push({
      key: "voucher",
      label: "Voucher",
      sub: r.voucher_code ?? undefined,
      value: `− ${formatRupiah(voucherTotal, activeLang)}`,
      tone: "good",
    });
  }
  if (Number(r.service_charge) > 0) {
    extras.push({ key: "service", label: "Service", value: formatRupiah(r.service_charge, activeLang) });
  }
  if (Number(r.delivery_fee) > 0) {
    extras.push({ key: "delivery", label: t("Ongkos kirim", "Delivery fee"), value: formatRupiah(r.delivery_fee, activeLang) });
  }
  if (Number(r.tax_total) > 0) {
    extras.push({
      key: "tax",
      label: taxLineLabel(r.tax_label, r.tax_rate, r.tax_inclusive, activeLang),
      value: formatRupiah(r.tax_total, activeLang),
    });
  }
  const rounding = Number(r.rounding);
  if (rounding !== 0) {
    extras.push({
      key: "rounding",
      label: t("Pembulatan", "Rounding"),
      value: rounding > 0 ? `+ ${formatRupiah(rounding, activeLang)}` : `− ${formatRupiah(Math.abs(rounding), activeLang)}`,
    });
  }

  const positivePayments = r.payments.filter((p) => Number(p.amount) > 0);
  const negativePayments = r.payments.filter((p) => Number(p.amount) < 0);
  const netPaid = r.payments.reduce((sum, p) => sum + Number(p.amount), 0);
  const isVoided = r.status === "voided";
  const isRefunded = r.status === "refunded";
  const isReversed = isVoided || isRefunded;
  const reversalReasons = isReversed ? reversalReasonsOf(r.lines) : [];

  return (
    <main className="struk-main gm-root">
      <article
        className="struk-paper"
        aria-label={t(`Struk ${r.business_name}`, `${r.business_name} receipt`)}
      >
        <div className="gm-sheet struk-sheet">
          <header className="struk-shop">
            {r.business_logo ? (
              <h1>
                <Wordmark className="w-[172px]" title={r.business_name} />
              </h1>
            ) : (
              <h1 className="text-[22px] font-[720] leading-[27px] tracking-[-0.02em]">{r.business_name}</h1>
            )}
            {r.business_address && (
              <p className="mt-1.5 max-w-[42ch] text-[13.5px] font-medium leading-[18px] text-[#555860]">
                {r.business_address}
              </p>
            )}
            {contact && <p className="text-[13.5px] font-medium leading-[18px] text-[#555860]">{contact}</p>}
          </header>

          <div className="struk-id mt-3.5 border-t border-[#e6e7eb] pt-3">
            <div className="flex min-h-[34px] items-center justify-between gap-3">
              <p className="text-[14px] font-[520] text-[#555860]">
                {whenDate} · {whenTime}
              </p>
              {isVoided ? (
                <span className="struk-chip" data-tone="bad">
                  <IconAlert className="h-4 w-4" /> {t("Dibatalkan", "Voided")}
                </span>
              ) : isRefunded ? (
                <span className="struk-chip" data-tone="info">
                  <IconAlert className="h-4 w-4" /> {t("Dikembalikan", "Refunded")}
                </span>
              ) : (
                <span className="struk-chip" data-tone="good">
                  <IconCheck className="h-4 w-4" /> {t("Lunas", "Paid")}
                </span>
              )}
            </div>
            <p
              data-long={calmHead.length > 14}
              className={`mt-0.5 break-words text-[clamp(36px,11.2vw,46px)] font-[720] leading-[1.06] tracking-[-0.03em] ${
                isReversed ? "text-[#555860]" : ""
              }`}
            >
              <span className="struk-only-screen">{calmHead}</span>
              <span className="struk-only-print">{head.main}</span>
            </p>
            <p className="mt-1 text-[16px] font-[620] leading-[21px] tracking-[-0.01em]">
              {head.sub ? `${head.sub} · ` : ""}
              {orderTypeLabel(r.order_type as OrderType, activeLang)}
            </p>
          </div>

          <ul
            className="struk-lines mt-3.5 space-y-3.5 border-t border-[#e6e7eb] py-3.5"
            aria-label={t("Daftar pesanan", "Order items")}
          >
            {positiveLines.map((l, i) => {
              const qty = Number(l.quantity);
              const unitPrice = Number(l.unit_price);
              const lineTotal = Number(l.line_total);
              // unit_price is all-in (modifiers already included), so gross is unit × qty.
              const modUnitSum = l.modifiers.reduce((s, m) => s + Number(m.price_delta), 0);
              const grossLine = unitPrice * qty;
              const hasLineDiscount = grossLine - lineTotal > 0.5;
              const showUnitBreakdown = qty !== 1 || modUnitSum > 0 || hasLineDiscount;
              const isPromoNote = Boolean(l.notes && /^promo:\s*/i.test(l.notes));
              const promoNoteText = l.notes ? l.notes.replace(/^promo:\s*/i, "").trim() : "";

              return (
                <li key={i} className="grid grid-cols-[minmax(26px,auto)_1fr_auto] gap-x-1.5">
                  <span
                    className={`text-[16px] font-bold leading-[20px] ${
                      isReversed ? "text-[#555860]" : "text-[color:var(--accent)]"
                    }`}
                  >
                    {formatQty(qty, activeLang)}×
                  </span>
                  <div className="min-w-0 text-[13.5px] font-medium leading-[18px] text-[#555860]">
                    <p
                      className={`text-[16px] font-semibold leading-[20px] tracking-[-0.01em] ${
                        isReversed ? "" : "text-[color:var(--ink)]"
                      }`}
                    >
                      {l.name}
                      {l.size ? ` · ${l.size}` : ""}
                    </p>
                    {showUnitBreakdown && (
                      <p>
                        {formatQty(qty, activeLang)} × {formatRupiah(unitPrice, activeLang)}
                        {hasLineDiscount ? (
                          <span className="block whitespace-nowrap">
                            {t("Diskon", "Discount")} −{formatRupiah(grossLine - lineTotal, activeLang)}
                          </span>
                        ) : null}
                      </p>
                    )}
                    {l.modifiers.map((m, j) => (
                      <p key={j}>
                        + {m.name}
                        {Number(m.price_delta) > 0 ? ` (+${formatRupiah(m.price_delta, activeLang)})` : null}
                      </p>
                    ))}
                    {l.notes &&
                      (isPromoNote ? (
                        <p className="struk-promo-tag">
                          <IconTag className="mt-[2px] h-3.5 w-3.5 shrink-0" />
                          <span>{promoNoteText}</span>
                        </p>
                      ) : (
                        <p className="break-words">{l.notes}</p>
                      ))}
                  </div>
                  <div className="shrink-0 whitespace-nowrap text-right">
                    <p
                      className={`text-[16px] font-semibold leading-[20px] tracking-[-0.01em] ${
                        isReversed ? "text-[#555860] line-through" : ""
                      }`}
                    >
                      {formatRupiah(lineTotal, activeLang)}
                    </p>
                    {hasLineDiscount && !isReversed && (
                      <p className="text-[13px] font-medium leading-[18px] text-[#555860] line-through">
                        {formatRupiah(grossLine, activeLang)}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          <dl className="space-y-[3px] border-t border-[#d9dbe0] pt-3.5 text-[15px] font-medium leading-[19px]">
            {extras.length > 0 && (
              <Row label={`Subtotal (${totalItemsLabel})`} value={formatRupiah(r.subtotal, activeLang)} />
            )}
            {extras.map((ex) => (
              <Row
                key={ex.key}
                label={ex.label}
                sub={ex.sub}
                value={ex.value}
                tone={isReversed ? undefined : ex.tone}
              />
            ))}
            <div className="flex items-baseline justify-between gap-3 !mt-1.5">
              <dt className="text-[17px] font-[650] leading-[22px]">
                Total
                {extras.length === 0 && (
                  <span className="ml-1.5 text-[14px] font-medium text-[#555860]">({totalItemsLabel})</span>
                )}
              </dt>
              <dd className={`gm-sum whitespace-nowrap ${isReversed ? "text-[#555860] line-through decoration-[1.5px]" : ""}`}>
                {formatRupiah(r.total, activeLang)}
              </dd>
            </div>
          </dl>

          {!isReversed && totalSavings > 0 && (
            <div className="gm-notice struk-good mt-2.5 !font-[660]">
              <span>{t("Total hemat", "You saved")}</span>
              <span className="whitespace-nowrap">{formatRupiah(totalSavings, activeLang)}</span>
            </div>
          )}

          {positivePayments.length > 0 && (
            <dl className="mt-3 space-y-[3px] border-t border-[#e6e7eb] pt-3 text-[15px] font-medium leading-[19px]">
              {positivePayments.map((p, i) => (
                <div key={i} className="space-y-[3px]">
                  <Row label={paymentLabel(p, activeLang)} value={formatRupiah(p.amount, activeLang)} />
                  {p.method === "cash" && p.tendered && Number(p.tendered) > Number(p.amount) && (
                    <>
                      <Row label={t("Diterima", "Tendered")} value={formatRupiah(p.tendered, activeLang)} />
                      <Row
                        label={t("Kembali", "Change")}
                        value={formatRupiah(Number(p.tendered) - Number(p.amount), activeLang)}
                        strong
                      />
                    </>
                  )}
                </div>
              ))}
            </dl>
          )}

          {isReversed && (negativePayments.length > 0 || reversalReasons.length > 0) && (
            <div className="gm-notice mt-3.5 !block !py-3" data-tone="info">
              <p className="font-[680]">
                {isVoided ? t("Rincian pembatalan", "Void summary") : t("Rincian pengembalian", "Refund summary")}
              </p>
              {negativePayments.length > 0 && (
                <dl className="mt-1.5 space-y-1">
                  {negativePayments.map((p, i) => (
                    <div key={i} className="flex items-baseline justify-between gap-3">
                      <dt className="min-w-0">{paymentLabel(p, activeLang)}</dt>
                      <dd className="shrink-0 whitespace-nowrap">
                        − {formatRupiah(Math.abs(Number(p.amount)), activeLang)}
                      </dd>
                    </div>
                  ))}
                  <div className="mt-1 flex items-baseline justify-between gap-3 border-t border-current/20 pt-1 font-[680]">
                    <dt>{t("Neto dibayar", "Net paid")}</dt>
                    <dd className="shrink-0 whitespace-nowrap">{formatRupiah(Math.max(0, netPaid), activeLang)}</dd>
                  </div>
                </dl>
              )}
              {reversalReasons.length > 0 && (
                <p className="mt-1.5">
                  {t("Alasan", "Reason")}: {reversalReasons.join("; ")}
                </p>
              )}
            </div>
          )}

          <footer className="mt-3.5 border-t border-[#e6e7eb] pt-3.5 text-[13.5px] font-medium leading-[18px] text-[#555860]">
            <p className="text-[17px] font-bold leading-[22px] tracking-[-0.02em] text-[color:var(--ink)]">
              {isReversed
                ? t("Struk ini sudah tidak berlaku.", "This receipt is no longer active.")
                : t("Terima kasih sudah mampir!", "Thank you for visiting!")}
            </p>
            {r.receipt_footer && <p className="mt-1 max-w-[42ch]">{r.receipt_footer}</p>}
            <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3">
              <button
                type="button"
                onClick={() => void copyRef(r.number)}
                aria-label={t(`Salin referensi ${r.number}`, `Copy reference ${r.number}`)}
                className="gm-press inline-flex min-h-[44px] items-center gap-1.5 text-[13px]"
              >
                <span>
                  Ref {r.number}
                  {r.service_date ? ` · ${serviceDateLabel(r.service_date, activeLang)}` : ""}
                </span>
                <span className="struk-no-print inline-flex items-center">
                  {refCopied ? (
                    <IconCheck className="h-4 w-4 text-[color:var(--good)]" />
                  ) : (
                    <IconCopy className="h-4 w-4" />
                  )}
                </span>
              </button>
              <p className="struk-no-print inline-flex items-center gap-1 text-[13px] max-[379px]:mb-3">
                <IconLeaf className="h-3.5 w-3.5" />
                {t("Struk digital · bebas kertas", "Digital receipt · paperless")}
              </p>
            </div>
            {!isReversed && (
              <p className="struk-no-print">
                {t(
                  "Simpan halaman ini, atau ambil tangkapan layar, sebagai bukti pembayaran.",
                  "Save this page or take a screenshot as proof of payment."
                )}
              </p>
            )}
          </footer>

          {showQr && qrSrc && (
            <div ref={qrRef} className="struk-no-print struk-qr mt-4 scroll-mb-28 rounded-[22px] bg-[#f5f6f8] px-5 py-5 text-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={qrSrc}
                alt={t("Kode QR untuk membuka struk ini", "QR code to open this receipt")}
                className="mx-auto h-48 w-48 rounded-2xl bg-white p-2.5"
              />
              <p className="mx-auto mt-3 max-w-[34ch] text-[14px] font-medium leading-[19px] text-[#555860]">
                {t(
                  "Pindai untuk membuka atau menyimpan salinan struk ini di HP lain.",
                  "Scan to open or save a copy of this receipt on another phone."
                )}
              </p>
            </div>
          )}
        </div>

        <div className="struk-no-print struk-dock flex-wrap">
          {shared === "refused" && (
            <p role="status" className="gm-notice basis-full" data-tone="info">
              {t(
                "Aplikasi ini tidak bisa menyalin. Ambil tangkapan layar struk ini saja.",
                "This app cannot copy. Take a screenshot of this receipt instead."
              )}
            </p>
          )}
          <button
            type="button"
            onClick={() => void keep(t(`Struk ${r.business_name}`, `${r.business_name} receipt`))}
            className="gm-cta gm-press min-w-0 flex-1 !w-auto !px-3"
          >
            {shared === "copied" ? (
              <>
                <IconCheck className="h-5 w-5" /> {t("Tautan tersalin", "Link copied")}
              </>
            ) : (
              <>
                <IconUpload className="h-5 w-5" /> {t("Simpan struk", "Save receipt")}
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => setShowQr((v) => !v)}
            aria-expanded={showQr}
            aria-label={t("Tampilkan kode QR struk", "Show receipt QR code")}
            className="struk-side gm-press"
          >
            <IconQrCode className="h-5 w-5" />
            <span>QR</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            aria-label={t("Cetak struk", "Print receipt")}
            className="struk-side gm-press"
          >
            <IconPrinter className="h-5 w-5" />
            <span>{t("Cetak", "Print")}</span>
          </button>
        </div>
      </article>
    </main>
  );
}

function Row({
  label,
  sub,
  value,
  tone,
  strong,
}: {
  label: string;
  sub?: string;
  value: string;
  tone?: "good";
  strong?: boolean;
}) {
  const inlineSub = Boolean(sub && sub.length <= 14);
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className={`min-w-0 ${strong ? "font-[650]" : "text-[#555860]"}`}>
        {label}
        {sub && inlineSub && ` · ${sub}`}
        {sub && !inlineSub && <span className="block text-[13.5px] leading-[17px]">{sub}</span>}
      </dt>
      <dd
        className={`shrink-0 whitespace-nowrap ${strong ? "font-[680]" : "font-[560]"} ${
          tone === "good" ? "text-[color:var(--good)]" : ""
        }`}
      >
        {value}
      </dd>
    </div>
  );
}
