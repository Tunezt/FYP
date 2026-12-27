"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { IconCheck, IconChevronRight, IconNote, IconReceipt } from "@/components/icons";
import { DishPhoto } from "@/components/DishPhoto";
import { MoonSpinner } from "@/components/motion";
import { api, ApiError } from "@/lib/api";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { clockTime, minutesSince, taxLineLabel } from "@/lib/pos";
import { IconRefresh } from "./menuIcons";
import { MenuBrand, signedRupiah, tableName, TroublePage, type Ticket, type TicketLine } from "./menuTypes";

type DisplayLine = TicketLine & {
  quantityNum: number;
  lineTotalNum: number;
};

type RoundGroup = {
  round: number;
  lines: DisplayLine[];
  allSent: boolean;
  noneSent: boolean;
  hasMixed: boolean;
  itemCount: number;
};

function mergeIdenticalLines(lines: TicketLine[]): DisplayLine[] {
  const out: DisplayLine[] = [];
  const byKey = new Map<string, DisplayLine>();
  for (const l of lines) {
    const qty = Number(l.quantity);
    const total = Number(l.line_total);
    const key = [
      l.name,
      l.modifiers.join("\u001f"),
      l.notes ?? "",
      l.unit_price,
      l.mine ? "1" : "0",
      l.sent ? "1" : "0",
    ].join("\u001e");
    const existing = byKey.get(key);
    if (existing) {
      existing.quantityNum += qty;
      existing.lineTotalNum += total;
      existing.quantity = String(existing.quantityNum);
      existing.line_total = String(existing.lineTotalNum);
    } else {
      const entry: DisplayLine = { ...l, quantityNum: qty, lineTotalNum: total };
      byKey.set(key, entry);
      out.push(entry);
    }
  }
  return out;
}

function buildRoundGroups(lines: TicketLine[]): { multiRound: boolean; groups: RoundGroup[] } {
  if (lines.length === 0) return { multiRound: false, groups: [] };

  const explicitRounds = lines.map((l) =>
    typeof l.round === "number" && l.round > 0 ? l.round : null
  );
  const hasExplicitMulti =
    new Set(explicitRounds.filter((r): r is number => r !== null)).size > 1;

  const sentBatches = lines.map((l) =>
    typeof l.sent_batch === "number" && l.sent_batch > 0 ? l.sent_batch : null
  );
  const distinctBatches = new Set(sentBatches.filter((b): b is number => b !== null));
  const hasBatchMulti =
    distinctBatches.size > 1 ||
    (distinctBatches.size >= 1 && sentBatches.some((b) => b === null));

  const hasMixedSent = lines.some((l) => l.sent) && lines.some((l) => !l.sent);

  let keyed: { round: number; line: TicketLine }[];
  if (hasExplicitMulti) {
    keyed = lines.map((line) => ({
      round: line.round && line.round > 0 ? line.round : 1,
      line,
    }));
  } else if (hasBatchMulti) {
    const maxBatch = Math.max(...Array.from(distinctBatches));
    keyed = lines.map((line) => ({
      round: line.sent_batch && line.sent_batch > 0 ? line.sent_batch : maxBatch + 1,
      line,
    }));
  } else if (hasMixedSent) {
    keyed = lines.map((line) => ({ round: line.sent ? 1 : 2, line }));
  } else {
    const merged = mergeIdenticalLines(lines);
    const allSent = merged.every((l) => l.sent);
    const noneSent = merged.every((l) => !l.sent);
    return {
      multiRound: false,
      groups: [
        {
          round: 1,
          lines: merged,
          allSent,
          noneSent,
          hasMixed: !allSent && !noneSent,
          itemCount: merged.reduce((s, l) => s + l.quantityNum, 0),
        },
      ],
    };
  }

  const buckets = new Map<number, TicketLine[]>();
  for (const { round, line } of keyed) {
    const list = buckets.get(round) ?? [];
    list.push(line);
    buckets.set(round, list);
  }
  const orderedKeys = Array.from(buckets.keys()).sort((a, b) => a - b);
  const groups: RoundGroup[] = orderedKeys.map((round) => {
    const merged = mergeIdenticalLines(buckets.get(round) ?? []);
    const allSent = merged.every((l) => l.sent);
    const noneSent = merged.every((l) => !l.sent);
    return {
      round,
      lines: merged,
      allSent,
      noneSent,
      hasMixed: !allSent && !noneSent,
      itemCount: merged.reduce((s, l) => s + l.quantityNum, 0),
    };
  });
  return { multiRound: groups.length > 1, groups };
}

// Only what is known (bill-2): the cashier has or has not sent the items, and
// the bill is or is not paid. No kitchen progress is claimed from a printer.
// An order paid before it is made (takeaway) is on the kitchen screen, so its
// "ready" comes from the cook's own tap there (M11-T2 kitchen_state).
const DINE_IN_STEPS_ID = ["Menunggu kasir", "Dikirim ke dapur/bar", "Lunas"];
const DINE_IN_STEPS_EN = ["Waiting for cashier", "Sent to bar/kitchen", "Paid"];
const TAKEAWAY_STEPS_ID = ["Bayar di kasir", "Sedang dibuat", "Siap diambil"];
const TAKEAWAY_STEPS_EN = ["Pay at counter", "Being made", "Ready"];
// shortcut: a paid takeaway is watched for its "ready" up to this long; past it the kitchen screen is likely unused.
const KITCHEN_WATCH_MINUTES = 180;
const PAID_EVERY_MS = 20000;

export function OrderStatusView({
  token,
  placed,
  brand,
  note,
  onAgain,
  onAdd,
  onPaid,
  staleMs,
}: {
  token: string;
  /** `paid`: this phone has seen the order paid. */
  placed: { id: string; key: string | null; paid?: boolean };
  brand: string | null;
  /** Something to know about this order, above everything else. */
  note?: string | null;
  onAgain: () => void;
  onAdd: (table: string | null, orderNo?: string | null) => void;
  onPaid: () => void;
  /** Opened again this long after a finished order: that is another visit. */
  staleMs: number;
}) {
  const { lang, isEn, t } = useLang();
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  // Paid and only watched for a cancellation: a missed look says nothing.
  const settled = useRef(false);
  const { id, key } = placed;
  const load = useCallback(
    async (manual = false) => {
      if (manual) setRefreshing(true);
      try {
        const tk = await api<Ticket>(
          `/menu/${token}/orders/${id}${key ? `?key=${encodeURIComponent(key)}` : ""}`
        );
        setTicket(tk);
        setError(null);
        setUpdatedAt(new Date());
      } catch (e: unknown) {
        if (e instanceof ApiError && e.status === 404) setGone(true);
        else if (!settled.current)
          setError(
            t(
              "Status belum bisa diperbarui — periksa sinyal. Nomor pesananmu tetap berlaku.",
              "Could not refresh status — check your signal. Your order number is still valid."
            )
          );
      } finally {
        if (manual) setRefreshing(false);
      }
    },
    [token, id, key, t]
  );

  const finished = ticket !== null && (ticket.stage === "paid" || ticket.stage === "cancelled");
  const watchingKitchen =
    ticket !== null &&
    ticket.stage === "paid" &&
    ticket.order_type !== "dine_in" &&
    ticket.kitchen_state !== null &&
    ticket.kitchen_state !== "done" &&
    minutesSince(ticket.placed_at) < KITCHEN_WATCH_MINUTES;
  const over = ticket?.stage === "cancelled";
  const quiet = finished && !watchingKitchen;
  settled.current = quiet;
  useEffect(() => {
    void load(false);
    if (over) return;
    const look = () => {
      if (document.visibilityState === "visible") void load(false);
    };
    // Paid is not the end: the till can still cancel it, so it is looked at now and then.
    const timer = setInterval(look, quiet ? PAID_EVERY_MS : 6000);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [load, over, quiet]);

  // Remembered, so that a cancellation later on speaks of the money.
  const opened = useRef(false);
  const paidNow = ticket?.stage === "paid" && !placed.paid;
  useEffect(() => {
    if (!ticket) return;
    const first = !opened.current;
    opened.current = true;
    // One or the other: `onPaid` would bring back what `onAgain` just put away.
    if (first && finished && Date.now() - new Date(ticket.closed_at ?? ticket.placed_at).getTime() > staleMs) onAgain();
    else if (paidNow) onPaid();
  }, [ticket, finished, staleMs, onAgain, paidNow, onPaid]);

  // The moment it turns ready, a phone lying on the table buzzes once.
  const lastKitchen = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const now = ticket?.kitchen_state;
    if (lastKitchen.current !== undefined && lastKitchen.current !== now && now === "ready") {
      navigator.vibrate?.([140, 80, 140]);
    }
    if (ticket) lastKitchen.current = now ?? null;
  }, [ticket]);

  if (gone) {
    return (
      <TroublePage
        brand={brand ?? "Poernama"}
        title={t("Pesanan tidak ditemukan", "Order not found")}
        text={t(
          "Tanyakan ke kasir, atau buat pesanan baru dari menu.",
          "Ask at the counter, or place a new order from the menu."
        )}
      >
        <button type="button" onClick={onAgain} className="gm-cta gm-press mt-6">
          {t("Kembali ke menu", "Back to menu")}
        </button>
      </TroublePage>
    );
  }

  const stage = ticket?.stage;
  const dineIn = ticket?.order_type === "dine_in" && stage !== "pay";
  const steps = dineIn
    ? isEn
      ? DINE_IN_STEPS_EN
      : DINE_IN_STEPS_ID
    : isEn
      ? TAKEAWAY_STEPS_EN
      : TAKEAWAY_STEPS_ID;
  const stepIndex = !ticket
    ? -1
    : dineIn
      ? stage === "waiting"
        ? 0
        : stage === "sent"
          ? 1
          : 2
      : stage === "pay"
        ? 0
        : ticket.kitchen_state === "ready" || ticket.kitchen_state === "done"
          ? 2
          : 1;
  const cancelled = stage === "cancelled";
  const paid = stage === "paid";
  const kitchenReady = !dineIn && paid && ticket?.kitchen_state === "ready";
  const collected = !dineIn && paid && ticket?.kitchen_state === "done";
  // The last step is ticked only when it really happened: paid (table) or ready (takeaway).
  const lastDone = dineIn ? paid : kitchenReady || collected;
  const live = ticket !== null && (!finished || watchingKitchen);

  const headline = !ticket
    ? t("Memuat pesanan…", "Loading order…")
    : cancelled
      ? ticket.status === "refunded"
        ? t("Pesanan dikembalikan", "Order refunded")
        : t("Pesanan dibatalkan", "Order cancelled")
      : stage === "waiting"
        ? t("Menunggu konfirmasi kasir", "Waiting for cashier confirmation")
        : stage === "sent"
          ? t("Pesanan dikirim ke dapur/bar", "Sent to bar/kitchen")
          : stage === "pay"
            ? t("Sebutkan nomor ini di kasir", "Give this number at the counter")
            : kitchenReady
              ? t("Pesanan siap · ambil di kasir", "Ready · collect at the counter")
              : collected
                ? t("Sudah diambil · terima kasih!", "Collected · thank you!")
                : ticket.order_type === "takeaway"
                  ? t("Sudah dibayar · sedang dibuat", "Paid · being prepared")
                  : t("Lunas · terima kasih!", "Paid · thank you!");

  const sub = !ticket
    ? ""
    : cancelled
      ? ticket.was_paid || placed.paid || ticket.status === "refunded"
        ? t(
            "Pesanan ini dibatalkan. Tanya kasir soal uangnya.",
            "This order was cancelled. Ask the counter about your money."
          )
        : t(
            "Kasir tidak memproses pesanan ini. Silakan tanya di kasir.",
            "This order was not processed. Please check with the counter."
          )
      : stage === "waiting"
        ? t(
            "Kasir memeriksa pesananmu lalu mengirimnya ke dapur/bar. Nota akan diantar ke mejamu.",
            "Staff are reviewing your order before sending it to the bar/kitchen. Your table bill will be brought over."
          )
        : stage === "sent"
          ? t(
              "Nota diantar ke mejamu sebagai tanda pesanan diterima. Bayar di kasir sebelum pulang.",
              "A table bill confirms your order is in progress. Pay at the counter before leaving."
            )
          : stage === "pay"
            ? t(
                "Bayar di kasir dulu ya. Pesanan dibuat setelah dibayar.",
                "Please pay at the counter. Preparation begins once paid."
              )
            : kitchenReady
              ? t("Tunjukkan nomor ini di kasir.", "Show this number at the counter.")
              : collected
                ? t("Sampai jumpa lagi!", "See you again soon!")
                : ticket.order_type === "takeaway"
                  ? t(
                      "Sebutkan nomor pesananmu saat mengambil.",
                      "Give your order number when collecting."
                    )
                  : t("Sampai jumpa lagi!", "See you again soon!");

  const others = ticket
    ? ticket.lines.some((l) => !l.mine) && ticket.lines.some((l) => l.mine)
    : false;
  const hasMixedStatus =
    ticket !== null &&
    ticket.lines.some((l) => l.sent) &&
    ticket.lines.some((l) => !l.sent);
  const { multiRound, groups: roundGroups } = ticket
    ? buildRoundGroups(ticket.lines)
    : { multiRound: false, groups: [] };
  const displayNo = ticket ? ticket.order_no ?? ticket.code : "";
  const placedTime = ticket?.placed_at ? clockTime(ticket.placed_at, lang) : "";
  const updatedClock = updatedAt ? clockTime(updatedAt.toISOString(), lang) : null;
  const hasBottomBar =
    ticket !== null && ((ticket.can_add && dineIn && !paid && !cancelled) || finished);
  const itemCount = ticket
    ? ticket.lines.reduce((s, l) => s + Number(l.quantity), 0)
    : 0;
  const hasExtras =
    ticket !== null &&
    (Number(ticket.discount_total ?? 0) + Number(ticket.promo_total ?? 0) + Number(ticket.voucher_total ?? 0) > 0 ||
      Number(ticket.service_charge) > 0 ||
      Number(ticket.tax_total) > 0 ||
      Number(ticket.rounding) !== 0);
  const placeTag = ticket
    ? ticket.order_type === "takeaway"
      ? t("Bawa pulang", "Takeaway")
      : ticket.table_label
        ? tableName(ticket.table_label, isEn)
        : t("Makan di sini", "Dine-in")
    : "";

  const totalLabel = !ticket
    ? "Total"
    : cancelled
      ? t("Total pesanan", "Order total")
      : !ticket.is_estimate
        ? t("Total dibayar", "Total paid")
        : dineIn
          ? t("Total meja sementara", "Estimated table bill")
          : t("Total dibayar di kasir", "Total due at counter");

  const row = (label: string, value: string, saving = false) => (
    <div className="flex justify-between gap-3">
      <dt className="text-[#555860]">{label}</dt>
      <dd className={`font-[560] ${saving ? "text-[color:var(--good)]" : ""}`}>{value}</dd>
    </div>
  );

  return (
    <main className={`gm-paper ${hasBottomBar ? "pb-32" : "pb-10"}`}>
      <div className="gm-sheet">
        <div className="flex min-h-[44px] items-center justify-center">
          {brand ? (
            <MenuBrand name={brand} compact />
          ) : (
            <span className="gm-bone block h-6 w-[117px] !rounded-full" />
          )}
        </div>
        {note && (
          <p role="status" className="gm-notice mt-2" data-tone="warn">
            {note}
          </p>
        )}
        {!ticket ? (
          <section aria-busy="true" aria-label={headline}>
            <div className="gm-bone mt-6 h-4 w-28 !rounded-full" />
            <div className="gm-bone mt-3 h-11 w-28 !rounded-xl" />
            <div className="gm-bone mt-4 h-5 w-24 !rounded-full" />
            <p className="mt-6 flex items-center gap-2 text-[15px] font-medium text-[#555860]">
              <MoonSpinner className="h-5 w-5" /> {headline}
            </p>
            <div className="gm-bone mt-6 h-1.5 !rounded-full" />
            <div className="gm-bone mt-8 h-5 !rounded-full" />
            <div className="gm-bone mt-4 h-5 w-2/3 !rounded-full" />
          </section>
        ) : (
          <>
            <div className="mt-4 flex min-h-[44px] flex-wrap items-center justify-between gap-x-3">
              <p className="text-[14px] font-[520] leading-[18px] text-[#555860]">
                {t("Nomor pesanan", "Order number")}
                {placedTime ? ` · ${placedTime}` : ""}
              </p>
              {live && (
                <button
                  type="button"
                  onClick={() => void load(true)}
                  disabled={refreshing}
                  aria-label={t("Perbarui status pesanan", "Refresh order status")}
                  className="gm-press -mr-2 inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full px-2 text-[13px] font-[540] text-[#555860]"
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      error ? "bg-[color:var(--warn-mark)]" : "gm-live bg-[color:var(--good)]"
                    }`}
                    aria-hidden
                  />
                  {refreshing
                    ? t("Memperbarui…", "Refreshing…")
                    : error
                      ? updatedClock
                        ? t(`Terakhir ${updatedClock}`, `Last ${updatedClock}`)
                        : t("Coba perbarui", "Retry")
                      : t("Diperbarui otomatis", "Updates live")}
                  <IconRefresh className={`h-3.5 w-3.5 shrink-0 ${refreshing ? "gm-spin" : ""}`} />
                </button>
              )}
            </div>
            {/* A cancelled number is never struck through: the guest may still have to read it out. */}
            <p className={`gm-big mt-1 ${cancelled ? "text-[#555860]" : ""}`} data-long={displayNo.length > 4}>
              {displayNo}
            </p>
            <p className="mt-1.5 break-words text-[19px] font-[620] leading-[24px] tracking-[-0.015em]">
              {placeTag}
              {ticket.guest_name ? ` · ${ticket.guest_name}` : ""}
            </p>

            <div aria-live="polite">
              <div key={headline} className="gm-swap mt-6">
                <h1
                  className={`text-[21px] font-bold leading-[26px] tracking-[-0.02em] ${
                    cancelled && ticket?.status !== "refunded" ? "text-[color:var(--bad)]" : ""
                  }`}
                >
                  {headline}
                </h1>
                <p className="mt-1 text-[15px] font-medium leading-[21px] text-[#555860]">{sub}</p>
              </div>
            </div>

            {!cancelled && (
              <ol
                className="gm-bars mt-5"
                style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
                aria-label={t("Langkah pesanan", "Order progress")}
              >
                {steps.map((label, i) => {
                  const done = i < stepIndex || (lastDone && i === stepIndex);
                  const current = !done && i === stepIndex;
                  return (
                    <li
                      key={i}
                      data-state={done ? "done" : current ? "now" : "next"}
                      aria-current={current ? "step" : undefined}
                    >
                      <span aria-hidden />
                      <p>
                        {done && <IconCheck className="mt-[1.5px] h-3.5 w-3.5 shrink-0 text-[color:var(--good)]" />}
                        <span>{label}</span>
                      </p>
                    </li>
                  );
                })}
              </ol>
            )}

            {paid && ticket.receipt_code && (
              <Link
                href={`/struk/${encodeURIComponent(ticket.receipt_code)}`}
                className="gm-press mt-4 flex min-h-[52px] items-center justify-between gap-2 rounded-2xl bg-[color:var(--accent-soft)] px-4 text-[16px] font-[660] text-[color:var(--accent)]"
              >
                <span className="flex items-center gap-2.5">
                  <IconReceipt className="h-5 w-5 shrink-0" />
                  {t("Lihat struk digital", "View receipt")}
                </span>
                <IconChevronRight className="h-5 w-5 shrink-0" />
              </Link>
            )}

            {ticket.revised && !cancelled && !paid && (
              <p role="status" className="gm-notice mt-4" data-tone="info">
                {t(
                  "Kasir memperbarui pesananmu. Periksa isi dan totalnya di bawah.",
                  "Staff updated your order. Please review the items and total below."
                )}
              </p>
            )}
          </>
        )}

        {error && (
          <div role="alert" className="gm-notice mt-4" data-tone="warn">
            <span className="min-w-0 flex-1">{error}</span>
            <button type="button" onClick={() => void load(true)}>
              {t("Coba lagi", "Retry")}
            </button>
          </div>
        )}

        {ticket && (
          <section className="mt-4 border-t border-[#e6e7eb]" aria-label={t("Isi pesanan", "Order items")}>
            {roundGroups.map((grp, gi) => {
              const isAddon = gi > 0;
              const isLatestAddon = isAddon && gi === roundGroups.length - 1;
              const roundTitle = isAddon ? t(`Tambahan ${gi}`, `Add-on ${gi}`) : t("Pesanan awal", "First order");
              const waiting = t("Menunggu kasir", "Waiting for cashier");
              const sentWord = t("Dikirim ke dapur/bar", "Sent to bar/kitchen");
              return (
                <div key={grp.round} className={gi > 0 ? "border-t border-[#e6e7eb]" : ""}>
                  {multiRound && (
                    <div className="flex items-baseline justify-between gap-2 pt-3.5 text-[14px]">
                      <h2 className="font-[680]">{roundTitle}</h2>
                      {dineIn && ticket.status === "open" && (grp.allSent || grp.noneSent) ? (
                        grp.allSent ? (
                          <span className="font-[620] text-[color:var(--good)]">
                            <IconCheck className="mr-1 inline h-3.5 w-3.5 align-[-2px]" />
                            {t("Dikirim", "Sent")}
                          </span>
                        ) : (
                          <span className="font-[620]">
                            {!hasMixedStatus && isLatestAddon ? t("Baru", "New") : waiting}
                          </span>
                        )
                      ) : (
                        <span className="gm-aside">
                          {formatQty(grp.itemCount, lang)} {isEn ? (grp.itemCount === 1 ? "item" : "items") : "item"}
                        </span>
                      )}
                    </div>
                  )}
                  {/* One status for the whole order: the headline and the steps say it. */}
                  <ul className={`space-y-4 pb-4 ${multiRound ? "pt-4" : "pt-5"}`}>
                    {grp.lines.map((l, i) => (
                      <li key={i} className="flex gap-3">
                        <DishPhoto name={l.name} size={56} dim={cancelled} className="h-14 w-14 rounded-[15px]" />
                        <div className="min-w-0 flex-1 self-center text-[13.5px] font-medium leading-[18px] text-[#555860]">
                          <div className="flex justify-between gap-2 text-[16px] font-semibold leading-[20px] tracking-[-0.01em] text-[color:var(--ink)]">
                            <p className="min-w-0 [overflow-wrap:anywhere]">
                              <span className="font-bold text-[color:var(--accent)]">
                                {formatQty(l.quantityNum, lang)}×
                              </span>{" "}
                              {l.name}
                              {others && l.mine && (
                                <span className="ml-1.5 text-[13px] font-[620] text-[color:var(--accent)]">
                                  {t("Kamu", "Yours")}
                                </span>
                              )}
                            </p>
                            <span className="shrink-0">{formatRupiah(l.lineTotalNum)}</span>
                          </div>
                          {l.modifiers.length > 0 && <p>{l.modifiers.join(", ")}</p>}
                          {l.notes && (
                            <p className="break-words">
                              {t("Catatan", "Note")}: {l.notes}
                            </p>
                          )}
                          {dineIn && ticket.status === "open" && grp.hasMixed && (
                            <p className={l.sent ? "" : "font-[620] text-[color:var(--ink)]"}>
                              {l.sent ? sentWord : waiting}
                            </p>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}

            {(ticket.bonus ?? []).length > 0 && (
              <ul className="space-y-4 pb-4">
                {ticket.bonus!.map((b, i) => (
                  <li key={i} className="flex gap-3">
                    <DishPhoto name={b.name} size={56} dim={cancelled} className="h-14 w-14 rounded-[15px]" />
                    <div className="min-w-0 flex-1 self-center text-[13.5px] font-medium leading-[18px]">
                      <div className="flex justify-between gap-2 text-[16px] font-semibold leading-[20px] tracking-[-0.01em]">
                        <p className="min-w-0">
                          <span className="font-bold text-[color:var(--accent)]">{formatQty(b.quantity, lang)}×</span>{" "}
                          {b.size ? `${b.name} · ${b.size}` : b.name}
                        </p>
                        <span className="shrink-0">{formatRupiah(Number(b.unit_price) * Number(b.quantity))}</span>
                      </div>
                      <p className="font-[620] text-[color:var(--good)]">{t("Gratis", "Free")} · {b.promo_name}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {(ticket.bonus_out ?? []).length > 0 && !cancelled && (
              <p role="status" className="gm-notice mb-3.5" data-tone="warn">
                {isEn
                  ? `Free ${ticket.bonus_out!.map((b) => b.name).join(" and ")} sold out, so not on this order.`
                  : `${ticket.bonus_out!.map((b) => b.name).join(" dan ")} gratis habis, jadi tidak ikut di pesanan ini.`}
              </p>
            )}

            {ticket.note && (
              <p className="mb-3.5 flex items-start gap-2 rounded-xl bg-[#f5f6f8] px-3.5 py-2.5 text-[14px] font-medium leading-[19px]">
                <IconNote className="mt-0.5 h-4 w-4 shrink-0 text-[#555860]" />
                <span className="min-w-0 break-words">{ticket.note}</span>
              </p>
            )}

            <div className="border-t border-[#d9dbe0] pt-3.5">
              {hasExtras && (
                <dl className="mb-2 space-y-[3px] text-[15px] font-medium leading-[19px]">
                  {row("Subtotal", formatRupiah(ticket.subtotal))}
                  {Number(ticket.discount_total ?? 0) > 0 && row(t("Diskon", "Discount"), signedRupiah(-Number(ticket.discount_total)), true)}
                  {Number(ticket.promo_total ?? 0) > 0 && row("Promo", signedRupiah(-Number(ticket.promo_total)), true)}
                  {Number(ticket.voucher_total ?? 0) > 0 && row("Voucher", signedRupiah(-Number(ticket.voucher_total)), true)}
                  {Number(ticket.service_charge) > 0 && row("Service", formatRupiah(ticket.service_charge))}
                  {Number(ticket.tax_total) > 0 &&
                    row(
                      ticket.tax_label !== undefined || ticket.tax_rate !== undefined
                        ? taxLineLabel(ticket.tax_label, ticket.tax_rate, Boolean(ticket.tax_inclusive), lang)
                        : t("Pajak", "Tax"),
                      formatRupiah(ticket.tax_total)
                    )}
                  {Number(ticket.rounding) !== 0 && row(t("Pembulatan", "Rounding"), signedRupiah(ticket.rounding))}
                </dl>
              )}
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[15px] font-medium text-[#555860]">{totalLabel}</span>
                <span
                  className={`text-[28px] font-[710] leading-[34px] tracking-[-0.03em] ${
                    cancelled ? "text-[#555860] line-through decoration-[1.5px]" : ""
                  }`}
                >
                  {formatRupiah(ticket.total)}
                </span>
              </div>
              <p className="gm-aside mt-1.5 flex justify-between gap-3 !text-[13px]">
                <span>
                  {formatQty(itemCount, lang)} {isEn ? (itemCount === 1 ? "item" : "items") : "item"}
                </span>
                {ticket.code && ticket.code !== ticket.order_no && <span>Ref {ticket.code}</span>}
              </p>
            </div>

            {stage === "pay" && (
              <p className="mt-4 text-[14px] font-medium leading-[19px] text-[#555860]">
                {t(
                  `Simpan halaman ini dan tunjukkan nomor ${displayNo} di kasir.`,
                  `Keep this page open and show number ${displayNo} at the counter.`
                )}
              </p>
            )}
          </section>
        )}
      </div>

      {hasBottomBar && ticket && (
        <div className="gm-dock gm-dock-white !px-5">
          <div className="mx-auto max-w-[440px]">
            {ticket.can_add && dineIn && !paid && !cancelled ? (
              <button
                type="button"
                onClick={() => onAdd(ticket.table_label, ticket.order_no ?? ticket.code)}
                className="gm-cta gm-press"
              >
                {t("Tambah pesanan", "Add more items")}
              </button>
            ) : (
              <button type="button" onClick={onAgain} className="gm-cta gm-press">
                {t("Pesan lagi", "Order again")}
              </button>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
