"use client";

/** M15-T11 — the owner's way into a void or a refund.
 *
 * The till's own screen covers today, while the customer is still standing
 * there. This is the other case the roadmap names: a mistake found after the
 * shift closed, from the office, with no time pressure and the whole history to
 * search. Same endpoints, same manager-PIN guard, same `approvals` row (M15-T7)
 * — a void done from the dashboard must not be a different kind of void.
 *
 * The PIN is not proving who the owner is; they are already signed in. It stops
 * a dashboard left open on an unattended laptop from reversing a sale with one
 * click, and it puts a person rather than a session into the audit trail.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { lookAgain } from "@/lib/api";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { FormHint, missingText } from "@/components/FormHint";
import { formatQty, formatRupiah } from "@/lib/format";
import { dayLabel, timeLabel } from "@/lib/dates";
import { useLang } from "@/lib/i18n";
import { itemsOn } from "@/lib/types";
import type { OrderRow, OrdersPage, Receipt, ReversalResult } from "@/lib/types";
import { EmptyState, ErrorState, Glass, Skeleton } from "@/components/ui";
import { IconChevronDown, IconReceipt, IconSearch } from "@/components/icons";
import { SaveError, useSaveErrorText } from "@/components/SaveError";
import { useUnsaved } from "@/lib/unsaved";

const STATUS_LABEL_ID: Record<string, string> = {
  completed: "",
  voided: "dibatalkan",
  refunded: "dikembalikan",
};
const STATUS_LABEL_EN: Record<string, string> = {
  completed: "",
  voided: "voided",
  refunded: "refunded",
};

export function ReversalPanel({ tz, dayStart }: { tz?: string; dayStart?: number }) {
  const { lang, isEn, t } = useLang();
  const errorText = useSaveErrorText();
  const statusMap = isEn ? STATUS_LABEL_EN : STATUS_LABEL_ID;
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const mutate = useOwnerMutation();

  useEffect(() => {
    const id = setTimeout(() => setDebounced(query), query ? 250 : 0);
    return () => clearTimeout(id);
  }, [query]);

  const orders = useOwnerData<OrdersPage>(
    `/api/orders?limit=20&q=${encodeURIComponent(debounced)}`
  );

  const [openId, setOpenId] = useState<string | null>(null);
  const [mode, setMode] = useState<"void" | "refund" | null>(null);
  const [scope, setScope] = useState<"reversible" | "all">("reversible");
  const [showAll, setShowAll] = useState(false);
  const [restock, setRestock] = useState(true);
  const [pin, setPin] = useState("");
  const [note, setNote] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const pinRef = useRef<HTMLInputElement>(null);
  useUnsaved(note.trim() !== "" || pin !== "");

  const opened = useOwnerData<Receipt>(openId ? `/api/orders/${openId}/receipt` : null);
  // Only the receipt of the opened row: a slower or failed answer may never leave the one before it standing here.
  const receipt = openId && opened.data?.order_id === openId ? opened.data : null;

  const reset = useCallback(() => {
    setOpenId(null);
    setMode(null);
    setRestock(true);
    setPin("");
    setNote("");
    setSubmitted(false);
    setError(null);
  }, []);

  function open(row: OrderRow) {
    reset();
    setOpenId(row.id);
    setDone(null);
  }

  async function submit() {
    if (!receipt || !mode) return;
    if (!note.trim() || pin.length < 4) {
      setSubmitted(true);
      if (!note.trim()) noteRef.current?.focus();
      else pinRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { manager_pin: pin, note: note.trim() || null };
      if (mode === "refund") body.restock = restock;
      const result = await mutate<ReversalResult>(`/api/orders/${receipt.order_id}/${mode}`, body);
      setDone(
        `#${receipt.number} ${
          result.status === "voided" ? t("dibatalkan", "voided") : t("dikembalikan", "refunded")
        } — ${formatRupiah(receipt.total, lang)}`
      );
      reset();
      lookAgain(); // the totals and the history on this page change with it
    } catch (e) {
      setError(errorText(e, t("Gagal memproses. Coba lagi.", "Could not process. Try again.")));
    } finally {
      setBusy(false);
    }
  }

  const allRows = orders.data?.rows ?? [];
  const reversibleRows = allRows.filter((r) => r.status === "completed");
  const hasReversed = allRows.length > reversibleRows.length;
  const rows = query.trim() || scope === "all" || !hasReversed ? allRows : reversibleRows;
  const INITIAL_ROWS = 8;
  const visibleRows = query.trim() || showAll ? rows : rows.slice(0, INITIAL_ROWS);
  const reversalMissing = missingText(
    t("Isi", "Enter"),
    [
      !note.trim() && t("alasan", "a reason"),
      pin.length < 4 && t("PIN pemilik atau manajer", "owner or manager PIN"),
    ],
    lang
  );

  return (
    <Glass className="px-4 pb-2 pt-4 md:px-5 md:pt-5">
      <h2 className="section-title">{t("Batalkan atau kembalikan transaksi", "Void or refund a sale")}</h2>
      <p className="ink-soft mt-1 text-sm">
        {t(
          "Untuk kesalahan yang baru ketahuan setelah shift ditutup. Kasir bisa membatalkan transaksi hari ini sendiri dari layar kasir. Perlu PIN pemilik atau manajer, dan setiap persetujuan tercatat di Keuangan.",
          "For mistakes caught after the shift has closed. Cashiers can reverse today's sales from the POS till. Requires an owner or manager PIN, and every approval is logged under Finances."
        )}
      </p>

      {done && <p className="notice notice-good mt-3">{done}</p>}

      <div className="mt-4">
        <div className="relative">
          <IconSearch className="ink-faint pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2" />
          <input
            className="field pl-10"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("Cari nomor struk, mis. A1B2C3D4", "Receipt no., e.g. A1B2C3D4")}
            aria-label={t("Cari nomor struk", "Search receipt reference")}
          />
        </div>
        {!query.trim() && hasReversed && (
          <div className="mt-2.5 flex flex-wrap gap-1.5" role="group" aria-label={t("Filter transaksi", "Filter sales")}>
            <button
              type="button"
              onClick={() => {
                setScope("reversible");
                reset();
              }}
              aria-pressed={scope === "reversible"}
              className="choice-chip"
            >
              {t("Bisa dibalik", "Reversible")}
              <span className="chip-count tabular-nums">{reversibleRows.length}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setScope("all");
                reset();
              }}
              aria-pressed={scope === "all"}
              className="choice-chip"
            >
              {(orders.data?.total ?? 0) > allRows.length ? t("Terbaru", "Latest") : t("Semua", "All")}
              <span className="chip-count tabular-nums">{allRows.length}</span>
            </button>
          </div>
        )}

        {orders.loading && !orders.data ? (
          <ul className="mt-2 divide-y divide-[color:var(--hairline)]" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <li key={i} className="flex items-center gap-3 py-3">
                <div className="w-16 shrink-0 space-y-1.5">
                  <Skeleton className="h-3 w-12 rounded" />
                  <Skeleton className="h-2.5 w-9 rounded" />
                </div>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-24 rounded-lg" />
                  <Skeleton className="h-3 w-28 rounded" />
                </div>
                <Skeleton className="h-4 w-16 shrink-0 rounded-lg" />
              </li>
            ))}
          </ul>
        ) : orders.error && !orders.data ? (
          <ErrorState onRetry={orders.reload} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<IconReceipt className="h-5 w-5" />} title={t("Tidak ada transaksi", "No transactions")}>
            {query
              ? t("Nomor struk itu tidak ditemukan.", "No receipt found matching that reference.")
              : t("Belum ada transaksi yang tercatat.", "No recorded transactions yet.")}
          </EmptyState>
        ) : (
          <>
          <ul className="mt-2">
            {visibleRows.map((row) => {
              const isOpen = openId === row.id;
              const label = statusMap[row.status] ?? row.status;
              return (
                <li key={row.id} className="hairline-t first:border-t-0">
                  <button
                    onClick={() => !busy && (isOpen ? reset() : open(row))}
                    aria-expanded={isOpen}
                    className="list-row list-row-action border-b-0"
                  >
                    <span className="ink-faint w-20 shrink-0 text-xs">
                      {dayLabel(new Date(row.sold_at), tz, dayStart, new Date(), lang)}
                      <span className="block tabular-nums">{timeLabel(new Date(row.sold_at), tz, lang)}</span>
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                        <span className="tabular-nums">#{row.number}</span>
                        {label && (
                          <span className={row.status === "voided" ? "pill-bad" : "pill-quiet"}>{label}</span>
                        )}
                      </p>
                      <p className="ink-faint text-xs leading-snug [overflow-wrap:anywhere]">
                        {itemsOn(row)} {t("item", itemsOn(row) === 1 ? "item" : "items")}
                        {row.staff_name ? ` · ${row.staff_name}` : ""}
                        {row.customer_name ? ` · ${row.customer_name}` : ""}
                        {row.entry_source === "manual_backdated" && t(" · dari nota kertas", " · from paper slip")}
                      </p>
                    </div>
                    <span className={`shrink-0 text-sm font-semibold tabular-nums ${row.status === "voided" ? "ink-faint line-through" : ""}`}>
                      {formatRupiah(row.total, lang)}
                    </span>
                    <IconChevronDown
                      className={`row-chevron h-4 w-4 shrink-0 ${isOpen ? "rotate-180" : ""}`}
                      aria-hidden
                    />
                  </button>

                  {isOpen && (
                    <div className="pb-4 pt-0.5">
                      {!receipt && opened.error && !opened.loading ? (
                        <p className="ink-soft py-2 text-sm" role="alert">
                          {t("Gagal memuat isi struk.", "Failed to load receipt items.")}{" "}
                          <button type="button" onClick={opened.reload} className="min-h-[44px] font-semibold underline xl:min-h-0">
                            {t("Coba lagi", "Try again")}
                          </button>
                        </p>
                      ) : !receipt ? (
                        <Skeleton className="h-24" />
                      ) : (
                        <>
                          <ul className="ink-soft surface-inset mb-3 space-y-1 rounded-xl px-3 py-2 text-sm">
                            {receipt.lines
                              .filter((l) => Number(l.quantity) > 0)
                              .map((l, i) => (
                                <li key={i} className="flex justify-between gap-3">
                                  <span className="min-w-0 [overflow-wrap:anywhere]">
                                    {formatQty(l.quantity, lang)}× {l.name}
                                    {l.size ? ` · ${l.size}` : ""}
                                  </span>
                                  <span className="tabular-nums">{formatRupiah(l.line_total, lang)}</span>
                                </li>
                              ))}
                          </ul>

                          {row.status !== "completed" ? (
                            <p className="ink-soft text-sm">
                              {t(
                                `Transaksi ini sudah ${label} — tidak bisa dibalik lagi.`,
                                `This sale has already been ${label} — it cannot be reversed again.`
                              )}
                            </p>
                          ) : (
                            <div className="space-y-3">
                              <div className="grid gap-2 sm:grid-cols-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setMode("void");
                                    setSubmitted(false);
                                  }}
                                  aria-pressed={mode === "void"}
                                  className="choice-card"
                                >
                                  {t("Batalkan", "Void")}
                                  <span className="ink-faint block text-xs font-normal">
                                    {t("transaksinya tidak pernah terjadi", "sale entered by mistake")}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setMode("refund");
                                    setSubmitted(false);
                                  }}
                                  aria-pressed={mode === "refund"}
                                  className="choice-card"
                                >
                                  {t("Kembalikan", "Refund")}
                                  <span className="ink-faint block text-xs font-normal">
                                    {t("uang dikembalikan ke pembeli", "money returned to customer")}
                                  </span>
                                </button>
                              </div>

                              {mode && (
                                <>
                                  {mode === "refund" && (
                                    <label className="flex min-h-[44px] cursor-pointer items-center justify-between gap-3 text-sm">
                                      <span>
                                        {t("Barang kembali ke stok", "Return items to stock")}
                                        <span className="ink-faint block text-xs">
                                          {t(
                                            "matikan kalau barangnya sudah terpakai, tumpah, atau dibuang",
                                            "turn off if the item was consumed, spilled, or discarded"
                                          )}
                                        </span>
                                      </span>
                                      <input
                                        type="checkbox"
                                        checked={restock}
                                        onChange={(e) => setRestock(e.target.checked)}
                                      />
                                    </label>
                                  )}
                                  <div className="grid gap-2 sm:grid-cols-2">
                                    <label className="block">
                                      <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                                        {t("Alasan", "Reason")}
                                      </span>
                                      <input
                                        ref={noteRef}
                                        className="field"
                                        value={note}
                                        onChange={(e) => setNote(e.target.value.slice(0, 200))}
                                        placeholder={t("cth. salah pencet menu", "e.g. wrong item tapped")}
                                        aria-invalid={submitted && !note.trim() ? true : undefined}
                                        required
                                      />
                                    </label>
                                    <label className="block">
                                      <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                                        {t("PIN pemilik / manajer", "Owner / manager PIN")}
                                      </span>
                                      <input
                                        ref={pinRef}
                                        className="field tabular-nums"
                                        type="password"
                                        inputMode="numeric"
                                        value={pin}
                                        onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                                        placeholder="••••"
                                        aria-invalid={submitted && pin.length < 4 ? true : undefined}
                                        required
                                      />
                                    </label>
                                  </div>
                                  {(receipt.payments ?? []).some((p) => p.method === "cash") && (
                                    <p className="ink-soft text-[13px] leading-snug">
                                      {t(
                                        "Dibayar tunai. Dari sini hitungan laci kasir tidak berubah. Kalau uangnya keluar dari laci, lakukan ini di layar kasir, menu Riwayat.",
                                        "Paid in cash. From here the till's drawer count does not change. If the money comes out of the drawer, do this on the till, under Transactions."
                                      )}
                                    </p>
                                  )}
                                  <SaveError text={error} />
                                  <button
                                    onClick={submit}
                                    disabled={busy}
                                    data-incomplete={reversalMissing ? "true" : undefined}
                                    className="btn-danger min-h-[44px] px-5 py-2.5 text-sm xl:min-h-0"
                                  >
                                    {busy
                                      ? t("Memproses…", "Processing…")
                                      : mode === "void"
                                        ? t(`Batalkan #${receipt.number}`, `Void #${receipt.number}`)
                                        : t(
                                            `Kembalikan ${formatRupiah(receipt.total, lang)}`,
                                            `Refund ${formatRupiah(receipt.total, lang)}`
                                          )}
                                  </button>
                                  <FormHint
                                    className={`!text-left ${submitted && reversalMissing ? "!text-[color:var(--bad)] font-medium" : ""}`}
                                    missing={reversalMissing}
                                  />
                                </>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {!query.trim() && rows.length > INITIAL_ROWS && (
            <div className="hairline-t py-2.5 text-center">
              <button
                type="button"
                onClick={() => setShowAll((s) => !s)}
                className="chip-btn"
              >
                {showAll
                  ? t("Tampilkan lebih sedikit", "Show fewer")
                  : t(`Lihat semua (${rows.length})`, `Show all (${rows.length})`)}
              </button>
            </div>
          )}
          </>
        )}
      </div>
    </Glass>
  );
}
