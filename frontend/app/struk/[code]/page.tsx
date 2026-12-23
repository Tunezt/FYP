"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import QRCode from "qrcode";
import { api, ApiError } from "@/lib/api";
import { formatQty, formatRupiah } from "@/lib/format";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { orderHeading, paymentLabel, serviceDateLabel, taxLineLabel } from "@/lib/pos";
import { orderTypeLabel, type OrderType } from "@/lib/types";
import type { Receipt } from "@/components/pos/Receipts";
import { BrandMark, Skeleton } from "@/components/ui";
import { Wordmark } from "@/components/Wordmark";
import { MoonSpinner } from "@/components/motion";
import {
  IconAlert,
  IconCheck,
  IconCopy,
  IconLeaf,
  IconPrinter,
  IconReceipt,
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
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [shared, setShared] = useState<"copied" | null>(null);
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
    try {
      await navigator.clipboard.writeText(url);
      setShared("copied");
      window.setTimeout(() => setShared(null), 2200);
    } catch {}
  }

  async function copyRef(number: string) {
    try {
      await navigator.clipboard.writeText(number);
      setRefCopied(true);
      window.setTimeout(() => setRefCopied(false), 1800);
    } catch {}
  }

  useEffect(() => {
    void loadReceipt();
  }, [loadReceipt]);

  if (error) {
    const isNotFound = error.kind === "not_found";
    return (
      <main className="struk-main flex items-center justify-center px-4 py-10">
        <div className="receipt-shadow w-full max-w-sm">
          <div className="receipt-paper struk-error-sheet px-6 pb-10 pt-8 text-center">
            <span
              className="surface-inset ink-faint mx-auto flex h-12 w-12 items-center justify-center rounded-full"
              aria-hidden
            >
              <IconReceipt className="h-5 w-5" />
            </span>
            <h1 className="mt-4 text-[19px] font-semibold tracking-[-0.015em]">
              {t("Struk tidak bisa dibuka", "Receipt unavailable")}
            </h1>
            <p className="ink-soft mt-1.5 text-balance text-sm leading-relaxed">{error}</p>
            <ul className="struk-rule-dashed ink-soft mt-5 list-disc space-y-1.5 pl-4 pt-4 text-left text-[13px] leading-snug">
              <li>{t("Pastikan tautan struk terbuka lengkap, tidak terpotong.", "Make sure the full receipt link was opened without being cut off.")}</li>
              <li>{t("Atau minta kasir menampilkan ulang kode QR struk.", "Or ask the cashier to display the receipt QR code again.")}</li>
            </ul>
            <button
              type="button"
              onClick={loadReceipt}
              className="btn-accent mt-6 min-h-[2.75rem] w-full py-2.5 text-sm"
            >
              {t("Coba lagi", "Try again")}
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (loading || !receipt) {
    return (
      <main className="struk-main flex items-center justify-center px-4">
        <p className="ink-soft flex items-center gap-2 text-sm" role="status">
          <MoonSpinner /> {t("Membuka struk…", "Opening receipt…")}
        </p>
      </main>
    );
  }

  const r = receipt;
  const activeLang = normalizeLang(r.language_preference ?? lang);
  const en = activeLang === "en";
  const whenDate = new Date(r.sold_at).toLocaleDateString(en ? "en-GB" : "id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const whenTime = new Date(r.sold_at).toLocaleTimeString(en ? "en-GB" : "id-ID", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const head = orderHeading(r, activeLang);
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
    <main className="struk-main px-4 py-3 sm:py-10">
      <div className="receipt-shadow mx-auto w-full max-w-[24rem]">
        <article
          className="receipt-paper struk-sheet"
          aria-label={t(`Struk ${r.business_name}`, `${r.business_name} receipt`)}
        >
          {/* Top stub: café identity + order callout + status */}
          <div className="struk-stub px-5 pb-3 pt-4">
            <header className="text-center">
              {r.business_logo ? (
                <h1>
                  <Wordmark className="mx-auto w-[62%] max-w-[206px]" title={r.business_name} />
                </h1>
              ) : (
                <h1 className="text-[20px] font-semibold uppercase tracking-[0.06em]">{r.business_name}</h1>
              )}
              {r.business_address && (
                <p className="ink-soft mx-auto mt-1 max-w-[36ch] text-[12.5px] leading-snug">
                  {r.business_address}
                </p>
              )}
              {contact && <p className="ink-soft mt-0.5 text-[12px]">{contact}</p>}
            </header>

            <div className="hairline-t mt-2.5 pt-2.5 text-center">
              <p className="text-[28px] font-semibold leading-[1.06] tracking-[-0.025em] sm:text-[30px]">{head.main}</p>
              {head.sub && <p className="ink-soft mt-0.5 text-[13.5px] font-medium">{head.sub}</p>}
              <div className="mt-1.5 flex flex-wrap items-center justify-center gap-1.5">
                {isVoided ? (
                  <span className="pill-bad inline-flex items-center gap-1">
                    <IconAlert className="h-3.5 w-3.5" /> {t("Dibatalkan", "Voided")}
                  </span>
                ) : isRefunded ? (
                  <span className="pill-warn inline-flex items-center gap-1">
                    <IconAlert className="h-3.5 w-3.5" /> {t("Dikembalikan", "Refunded")}
                  </span>
                ) : (
                  <span className="pill-good inline-flex items-center gap-1">
                    <IconCheck className="h-3.5 w-3.5" /> {t("Lunas", "Paid")}
                  </span>
                )}
                <span className="pill-quiet">{orderTypeLabel(r.order_type as OrderType, activeLang)}</span>
              </div>
              <p className="ink-faint mt-1 text-[12px] tabular-nums">
                {whenDate} · {whenTime}
              </p>
            </div>
          </div>

          {/* Ledger body: items + accounting + payments + footer */}
          <div className="struk-body px-5 pb-6 pt-3.5">
            <ul className="space-y-2" aria-label={t("Daftar pesanan", "Order items")}>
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
                  <li key={i} className="grid grid-cols-[auto_1fr_auto] items-start gap-x-2.5">
                    <span className={`struk-qty mt-0.5 tabular-nums ${isReversed ? "opacity-55" : ""}`}>
                      {formatQty(qty, activeLang)}
                    </span>
                    <div className="min-w-0">
                      <p className={`text-[14.5px] font-medium leading-snug ${isReversed ? "ink-soft" : ""}`}>
                        {l.name}
                        {l.size ? <span className="ink-soft font-normal"> · {l.size}</span> : null}
                      </p>
                      {showUnitBreakdown && (
                        <p className="ink-faint mt-0.5 text-[12.5px] tabular-nums">
                          {formatQty(qty, activeLang)} × {formatRupiah(unitPrice, activeLang)}
                          {hasLineDiscount ? (
                            <span className="block whitespace-nowrap">
                              {t("Diskon", "Discount")} −{formatRupiah(grossLine - lineTotal, activeLang)}
                            </span>
                          ) : null}
                        </p>
                      )}
                      {l.modifiers.map((m, j) => (
                        <p key={j} className="ink-soft mt-0.5 text-[12.5px] leading-snug">
                          + {m.name}
                          {Number(m.price_delta) > 0 ? (
                            <span className="tabular-nums"> (+{formatRupiah(m.price_delta, activeLang)})</span>
                          ) : null}
                        </p>
                      ))}
                      {l.notes &&
                        (isPromoNote ? (
                          <p className="struk-promo-tag">
                            <IconTag className="mt-[2px] h-3 w-3 shrink-0" />
                            <span>{promoNoteText}</span>
                          </p>
                        ) : (
                          <p className="ink-soft mt-0.5 text-[12.5px] italic leading-snug">{l.notes}</p>
                        ))}
                    </div>
                    <div className="shrink-0 text-right tabular-nums">
                      {hasLineDiscount && !isReversed && (
                        <p className="ink-faint text-[11.5px] leading-tight line-through">
                          {formatRupiah(grossLine, activeLang)}
                        </p>
                      )}
                      <p
                        className={`whitespace-nowrap text-[14.5px] font-medium leading-snug ${
                          isReversed ? "ink-faint line-through" : ""
                        }`}
                      >
                        {formatRupiah(lineTotal, activeLang)}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>

            <dl className="struk-rule-dashed mt-3 space-y-1 pt-3 text-[13.5px]">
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
              <div className="hairline-t mt-2 flex items-baseline justify-between gap-3 pt-2">
                <dt className={`text-[15px] font-semibold ${isReversed ? "ink-soft" : ""}`}>
                  {t("Total", "Total")}
                  {extras.length === 0 && (
                    <span className="ink-faint ml-1.5 text-[12.5px] font-normal tabular-nums">({totalItemsLabel})</span>
                  )}
                </dt>
                <dd
                  className={`whitespace-nowrap text-[22px] font-semibold leading-none tracking-[-0.02em] tabular-nums ${
                    isReversed ? "ink-faint line-through" : ""
                  }`}
                >
                  {formatRupiah(r.total, activeLang)}
                </dd>
              </div>
            </dl>

            {!isReversed && totalSavings > 0 && (
              <div className="struk-savings mt-2 flex items-center justify-between rounded-xl px-3 py-1 text-[12px] font-medium">
                <span>{t("Total hemat", "You saved")}</span>
                <span className="whitespace-nowrap tabular-nums">{formatRupiah(totalSavings, activeLang)}</span>
              </div>
            )}

            {positivePayments.length > 0 && (
              <dl className="hairline-t mt-2.5 space-y-1 pt-2 text-[13.5px]">
                {positivePayments.map((p, i) => (
                  <div key={i} className="space-y-1">
                    <Row label={paymentLabel(p, activeLang)} value={formatRupiah(p.amount, activeLang)} />
                    {p.method === "cash" && p.tendered && Number(p.tendered) > Number(p.amount) && (
                      <>
                        <Row label={t("Diterima", "Tendered")} value={formatRupiah(p.tendered, activeLang)} muted />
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
              <div
                className={`mt-3.5 rounded-xl px-3.5 py-2.5 text-[12.5px] ${
                  isVoided ? "struk-reversal-void" : "struk-reversal-refund"
                }`}
              >
                <p className="font-semibold">
                  {isVoided ? t("Rincian pembatalan", "Void summary") : t("Rincian pengembalian", "Refund summary")}
                </p>
                {negativePayments.length > 0 && (
                  <dl className="mt-1.5 space-y-1">
                    {negativePayments.map((p, i) => (
                      <div key={i} className="flex items-baseline justify-between gap-3">
                        <dt className="min-w-0 opacity-90">{paymentLabel(p, activeLang)}</dt>
                        <dd className="shrink-0 whitespace-nowrap tabular-nums">
                          − {formatRupiah(Math.abs(Number(p.amount)), activeLang)}
                        </dd>
                      </div>
                    ))}
                    <div className="mt-1 flex items-baseline justify-between gap-3 border-t border-current/15 pt-1 font-semibold">
                      <dt>{t("Neto dibayar", "Net paid")}</dt>
                      <dd className="shrink-0 whitespace-nowrap tabular-nums">
                        {formatRupiah(Math.max(0, netPaid), activeLang)}
                      </dd>
                    </div>
                  </dl>
                )}
                {reversalReasons.length > 0 && (
                  <p className="mt-1.5 leading-snug opacity-90">
                    {t("Alasan", "Reason")}: {reversalReasons.join("; ")}
                  </p>
                )}
              </div>
            )}

            <footer className="struk-rule-dashed mt-3 pt-2.5 text-center">
              {r.receipt_footer && (
                <p className="ink-soft mx-auto max-w-[34ch] text-balance text-[12.5px] leading-snug">
                  {r.receipt_footer}
                </p>
              )}
              <p className="mt-1 text-[13px] font-medium">
                {isReversed
                  ? t("Struk ini sudah tidak berlaku.", "This receipt is no longer active.")
                  : t("Terima kasih sudah mampir!", "Thank you for visiting!")}
              </p>
              <div className="mt-0.5 flex items-center justify-center">
                <button
                  type="button"
                  onClick={() => void copyRef(r.number)}
                  aria-label={t(`Salin referensi ${r.number}`, `Copy reference ${r.number}`)}
                  className="ink-faint -my-2 inline-flex min-h-[2.75rem] items-center gap-1.5 rounded-full px-3 text-[11.5px] tabular-nums transition-colors hover:text-[color:var(--ink)]"
                >
                  <span>
                    Ref {r.number}
                    {r.service_date ? ` · ${serviceDateLabel(r.service_date, activeLang)}` : ""}
                  </span>
                  <span className="struk-no-print inline-flex items-center">
                    {refCopied ? <IconCheck className="h-3.5 w-3.5" /> : <IconCopy className="h-3.5 w-3.5" />}
                  </span>
                </button>
              </div>
              <p className="struk-no-print ink-faint mt-1 inline-flex items-center justify-center gap-1 text-[11px]">
                <IconLeaf className="h-3 w-3" />
                {t("Struk digital · bebas kertas", "Digital receipt · paperless")}
              </p>
            </footer>
          </div>
        </article>
      </div>

      <div className="receipt-after mx-auto mt-3 flex w-full max-w-[24rem] flex-col items-center gap-2">
        <div className="flex w-full items-center gap-2">
          <button
            type="button"
            onClick={() => void keep(t(`Struk ${r.business_name}`, `${r.business_name} receipt`))}
            className="btn-accent min-h-[2.75rem] flex-1 px-4 py-2.5 text-sm"
          >
            {shared === "copied" ? (
              <>
                <IconCheck className="h-4 w-4" /> {t("Tautan tersalin", "Link copied")}
              </>
            ) : (
              <>
                <IconUpload className="h-4 w-4" /> {t("Simpan struk", "Save receipt")}
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => setShowQr((v) => !v)}
            aria-expanded={showQr}
            aria-label={t("Tampilkan kode QR struk", "Show receipt QR code")}
            className="btn-quiet min-h-[2.75rem] px-3.5 py-2.5 text-sm"
          >
            <IconQrCode className="h-4 w-4" />
            <span>QR</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            aria-label={t("Cetak struk", "Print receipt")}
            className="btn-quiet min-h-[2.75rem] px-3.5 py-2.5 text-sm"
          >
            <IconPrinter className="h-4 w-4" />
            <span>{t("Cetak", "Print")}</span>
          </button>
        </div>

        {showQr && qrSrc && (
          <div ref={qrRef} className="struk-qr-drawer w-full scroll-mb-4 rounded-2xl px-5 py-4 text-center">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={qrSrc}
              alt={t("Kode QR untuk membuka struk ini", "QR code to open this receipt")}
              className="mx-auto h-44 w-44 rounded-xl bg-white p-2"
            />
            <p className="ink-soft mt-2 text-balance text-[12.5px]">
              {t(
                "Pindai untuk membuka atau menyimpan salinan struk ini di HP lain.",
                "Scan to open or save a copy of this receipt on another phone."
              )}
            </p>
          </div>
        )}

        {!isReversed && (
          <p className="ink-faint max-w-[36ch] text-balance text-center text-xs leading-relaxed">
            {t(
              "Simpan halaman ini, atau ambil tangkapan layar, sebagai bukti pembayaran.",
              "Save this page or take a screenshot as proof of payment."
            )}
          </p>
        )}
      </div>
    </main>
  );
}

function Row({
  label,
  sub,
  value,
  tone,
  muted,
  strong,
}: {
  label: string;
  sub?: string;
  value: string;
  tone?: "good";
  muted?: boolean;
  strong?: boolean;
}) {
  const inlineSub = Boolean(sub && sub.length <= 14);
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="min-w-0">
        <span className={strong ? "font-medium" : muted ? "ink-faint" : "ink-soft"}>{label}</span>
        {sub && inlineSub && <span className="ink-faint text-[12.5px]"> · {sub}</span>}
        {sub && !inlineSub && <span className="ink-faint block text-[12px] leading-snug">{sub}</span>}
      </dt>
      <dd
        className={`shrink-0 whitespace-nowrap tabular-nums ${strong ? "font-semibold" : ""}`}
        style={tone === "good" ? { color: "var(--good)" } : muted ? { color: "var(--ink-soft)" } : undefined}
      >
        {value}
      </dd>
    </div>
  );
}
