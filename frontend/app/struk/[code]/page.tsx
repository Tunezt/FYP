"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { formatQty, formatRupiah } from "@/lib/format";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { orderHeading, paymentLabel, serviceDateLabel, taxLineLabel } from "@/lib/pos";
import { orderTypeLabel, type OrderType } from "@/lib/types";
import type { Receipt } from "@/components/pos/Receipts";
import { Wordmark } from "@/components/Wordmark";
import { MoonSpinner } from "@/components/motion";
import { IconAlert, IconCheck, IconUpload } from "@/components/icons";

/** The receipt a customer opens by scanning the QR the till showed (till-5b,
 *  decision 4). No login: the unguessable code in the address is the key. The
 *  same content as the paper receipt, laid out for a phone. */
export default function ReceiptPage() {
  const { lang, isEn, syncLang, t } = useLang();
  const { code } = useParams<{ code: string }>();
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shared, setShared] = useState<"copied" | null>(null);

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

  useEffect(() => {
    api<Receipt>(`/public/struk/${encodeURIComponent(code)}`)
      .then((data) => {
        syncLang(data.language_preference);
        const en = normalizeLang(data.language_preference) === "en";
        document.title = en ? `${data.business_name} Receipt` : `Struk ${data.business_name}`;
        setReceipt(data);
      })
      .catch((e: unknown) =>
        setError(
          e instanceof ApiError
            ? e.detail
            : getActiveLang() === "en"
              ? "Could not load receipt — check your connection and reload."
              : "Struk belum bisa dimuat — periksa koneksi, lalu muat ulang."
        )
      );
  }, [code, syncLang]);

  if (error) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4">
        <div className="glass-card max-w-sm px-6 py-8 text-center">
          <span
            className="surface-inset ink-faint mx-auto flex h-11 w-11 items-center justify-center rounded-2xl"
            style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}
            aria-hidden
          >
            <IconAlert className="h-5 w-5" />
          </span>
          <p className="mt-3 text-lg font-semibold">{t("Struk tidak bisa dibuka", "Receipt unavailable")}</p>
          <p className="ink-soft mt-1 text-sm">{error}</p>
        </div>
      </main>
    );
  }
  if (!receipt) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4">
        <p className="ink-soft flex items-center gap-2 text-sm" role="status">
          <MoonSpinner /> {t("Membuka struk…", "Opening receipt…")}
        </p>
      </main>
    );
  }

  const r = receipt;
  const when = new Date(r.sold_at).toLocaleString(isEn ? "en-GB" : "id-ID", {
    day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const head = orderHeading(r, lang);
  const contact = [r.business_phone, r.business_instagram ? `IG ${r.business_instagram}` : null].filter(Boolean).join(" · ");
  const extras: [string, string][] = [];
  if (Number(r.discount_total) > 0) extras.push([t("Diskon", "Discount"), `− ${formatRupiah(r.discount_total)}`]);
  if (Number(r.promo_total) > 0) extras.push([`Promo${r.promo_names.length ? ` (${r.promo_names.join(", ")})` : ""}`, `− ${formatRupiah(r.promo_total)}`]);
  if (Number(r.voucher_total) > 0) extras.push([`Voucher ${r.voucher_code ?? ""}`.trim(), `− ${formatRupiah(r.voucher_total)}`]);
  if (Number(r.service_charge) > 0) extras.push(["Service", formatRupiah(r.service_charge)]);
  if (Number(r.delivery_fee) > 0) extras.push([t("Ongkos kirim", "Delivery fee"), formatRupiah(r.delivery_fee)]);
  if (Number(r.tax_total) > 0) extras.push([taxLineLabel(r.tax_label, r.tax_rate, r.tax_inclusive, lang), formatRupiah(r.tax_total)]);
  if (Number(r.rounding) !== 0) extras.push([t("Pembulatan", "Rounding"), formatRupiah(r.rounding)]);

  return (
    <main className="min-h-screen px-4 py-8">
      {/* The receipt comes out of the slot the way paper does, and ends in a
          torn edge: the same slip the counter prints, kept on a phone. */}
      <div className="receipt-shadow mx-auto w-full max-w-sm">
      <article className="receipt-paper px-5 pb-9 pt-6" aria-label={t(`Struk ${r.business_name}`, `${r.business_name} receipt`)}>
        <header className="text-center">
          {r.business_logo ? (
            <h1>
              <Wordmark className="mx-auto w-[72%]" title={r.business_name} />
            </h1>
          ) : (
            <h1 className="text-[22px] font-semibold uppercase tracking-[0.04em]">{r.business_name}</h1>
          )}
          {r.business_address && <p className="ink-soft mt-1 text-sm">{r.business_address}</p>}
          {contact && <p className="ink-soft text-sm">{contact}</p>}
        </header>

        <div className="hairline-t mt-4 pt-4 text-center">
          <p className="text-[30px] font-semibold leading-none tracking-[-0.02em]">{head.main}</p>
          {head.sub && <p className="mt-1 font-medium">{head.sub}</p>}
          <p className="ink-soft mt-2 text-sm">
            {orderTypeLabel(r.order_type as OrderType, lang)} · {when}
          </p>
          {r.status !== "completed" && (
            <p className="pill-bad mx-auto mt-2 w-fit">{r.status === "voided" ? t("Dibatalkan", "Voided") : t("Dikembalikan", "Refunded")}</p>
          )}
        </div>

        <ul className="hairline-t mt-4 space-y-3 pt-4">
          {r.lines
            .filter((l) => Number(l.quantity) > 0)
            .map((l, i) => (
              <li key={i} className="flex justify-between gap-3 text-[15px]">
                <div className="min-w-0">
                  <p className="font-medium">
                    {l.name}
                    {l.size ? <span className="font-normal"> · {l.size}</span> : null}
                  </p>
                  <p className="ink-soft text-[13px] tabular-nums">
                    {formatQty(l.quantity)} × {formatRupiah(l.unit_price)}
                  </p>
                  {l.modifiers.map((m, j) => (
                    <p key={j} className="ink-soft text-[13px]">
                      + {m.name}
                      {Number(m.price_delta) > 0 ? ` (${formatRupiah(m.price_delta)})` : ""}
                    </p>
                  ))}
                  {l.notes && <p className="ink-soft text-[13px] italic">{l.notes}</p>}
                </div>
                <p className="shrink-0 tabular-nums">{formatRupiah(l.line_total)}</p>
              </li>
            ))}
        </ul>

        <dl className="hairline-t mt-4 space-y-1 pt-4 text-[15px]">
          {extras.length > 0 && <Row label="Subtotal" value={formatRupiah(r.subtotal)} />}
          {extras.map(([label, value]) => (
            <Row key={label} label={label} value={value} />
          ))}
          <div className="flex justify-between pt-1 text-[19px] font-semibold">
            <dt>Total</dt>
            <dd className="tabular-nums">{formatRupiah(r.total)}</dd>
          </div>
          {r.payments
            .filter((p) => Number(p.amount) > 0)
            .map((p, i) => (
              <div key={i}>
                <Row label={paymentLabel(p, lang)} value={formatRupiah(p.amount)} />
                {p.method === "cash" && p.tendered && Number(p.tendered) > Number(p.amount) && (
                  <>
                    <Row label={t("Diterima", "Tendered")} value={formatRupiah(p.tendered)} />
                    <Row label={t("Kembali", "Change")} value={formatRupiah(Number(p.tendered) - Number(p.amount))} />
                  </>
                )}
              </div>
            ))}
        </dl>

        <footer className="hairline-t mt-4 pt-4 text-center">
          {r.receipt_footer && <p className="ink-soft mb-1 text-sm">{r.receipt_footer}</p>}
          <p className="text-sm">{t("Terima kasih sudah mampir!", "Thank you for visiting!")}</p>
          <p className="ink-faint mt-1 text-xs">
            Ref {r.number}
            {r.service_date ? ` · ${serviceDateLabel(r.service_date, lang)}` : ""}
          </p>
        </footer>
      </article>
      </div>
      <div className="receipt-after mx-auto mt-5 flex max-w-sm flex-col items-center gap-3">
        <button type="button" onClick={() => void keep(t(`Struk ${r.business_name}`, `${r.business_name} receipt`))} className="btn-quiet px-5 py-2.5 text-sm">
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
        <p className="ink-faint text-center text-xs">
          {t(
            "Simpan halaman ini, atau ambil tangkapan layar, sebagai bukti pembayaran.",
            "Save this page or take a screenshot as proof of payment."
          )}
        </p>
      </div>
    </main>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="ink-soft">{label}</dt>
      <dd className="shrink-0 whitespace-nowrap tabular-nums">{value}</dd>
    </div>
  );
}
