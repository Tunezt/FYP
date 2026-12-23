"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { IconCheck, IconChevronRight, IconNote, IconPlus, IconReceipt } from "@/components/icons";
import { MoonSpinner } from "@/components/motion";
import { Skeleton } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { formatQty, formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { clockTime, minutesSince, taxLineLabel } from "@/lib/pos";
import { IconRefresh } from "./menuIcons";
import { MenuBrand, type Ticket, type TicketLine } from "./menuTypes";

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

export function OrderStatusView({
  token,
  placed,
  businessName,
  onAgain,
  onAdd,
}: {
  token: string;
  placed: { id: string; key: string | null };
  businessName: string;
  onAgain: () => void;
  onAdd: (table: string | null, orderNo?: string | null) => void;
}) {
  const { lang, isEn, t } = useLang();
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  const load = useCallback(
    async (manual = false) => {
      if (manual) setRefreshing(true);
      try {
        const tk = await api<Ticket>(
          `/menu/${token}/orders/${placed.id}${placed.key ? `?key=${encodeURIComponent(placed.key)}` : ""}`
        );
        setTicket(tk);
        setError(null);
        setUpdatedAt(new Date());
      } catch (e: unknown) {
        if (e instanceof ApiError && e.status === 404) setGone(true);
        else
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
    [token, placed, t]
  );

  const finished = ticket !== null && (ticket.stage === "paid" || ticket.stage === "cancelled");
  const watchingKitchen =
    ticket !== null &&
    ticket.stage === "paid" &&
    ticket.order_type !== "dine_in" &&
    ticket.kitchen_state !== null &&
    ticket.kitchen_state !== "done" &&
    minutesSince(ticket.placed_at) < KITCHEN_WATCH_MINUTES;
  useEffect(() => {
    void load(false);
    if (finished && !watchingKitchen) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load(false);
    }, 6000);
    return () => clearInterval(id);
  }, [load, finished, watchingKitchen]);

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
      <main className="mx-auto flex min-h-[100dvh] max-w-md items-center justify-center px-6 py-10">
        <div className="w-full max-w-sm">
          <h1 className="text-[19px] font-semibold tracking-[-0.015em] text-[color:var(--ink)]">
            {t("Pesanan tidak ditemukan", "Order not found")}
          </h1>
          <p className="ink-soft mt-1.5 text-[14.5px] leading-relaxed">
            {t(
              "Tanyakan ke kasir, atau buat pesanan baru dari menu.",
              "Ask at the counter, or place a new order from the menu."
            )}
          </p>
          <button
            type="button"
            onClick={onAgain}
            className="btn-accent menu-press mt-5 min-h-[3rem] px-6 text-[15px]"
          >
            {t("Kembali ke menu", "Back to menu")}
          </button>
        </div>
      </main>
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
      ? t(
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
  const updatedClock = updatedAt
    ? updatedAt.toLocaleTimeString(isEn ? "en-GB" : "id-ID", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : null;
  const hasBottomBar =
    ticket !== null && ((ticket.can_add && dineIn && !paid && !cancelled) || finished);
  const itemCount = ticket
    ? ticket.lines.reduce((s, l) => s + Number(l.quantity), 0)
    : 0;
  const hasExtras =
    ticket !== null &&
    (Number(ticket.service_charge) > 0 ||
      Number(ticket.tax_total) > 0 ||
      Number(ticket.rounding) !== 0);
  const placeTag = ticket
    ? ticket.order_type === "takeaway"
      ? t("Bawa pulang", "Takeaway")
      : ticket.table_label ?? t("Makan di sini", "Dine-in")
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

  return (
    <main className={`mx-auto min-h-[100dvh] max-w-md px-4 pt-5 ${hasBottomBar ? "pb-28" : "pb-10"}`}>
      <header className="flex min-h-[2.75rem] items-center justify-between gap-3">
        <div className="min-w-0">
          {businessName ? (
            <MenuBrand name={businessName} compact />
          ) : (
            <Skeleton className="h-5 w-24 rounded-full" />
          )}
        </div>
        {live && (
          <button
            type="button"
            onClick={() => void load(true)}
            disabled={refreshing}
            aria-label={t("Perbarui status pesanan", "Refresh order status")}
            className="menu-press inline-flex min-h-[2.75rem] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[color:var(--surface)] px-3 py-1.5 text-[12px] font-medium text-[color:var(--ink-soft)] ring-1 ring-inset ring-[color:var(--border)] hover:text-[color:var(--ink)] disabled:opacity-60"
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${error ? "bg-[color:var(--warn)]" : "menu-live-dot bg-[color:var(--good)]"}`}
              aria-hidden
            />
            <span className="inline-flex items-center gap-1">
              {refreshing ? (
                t("Memperbarui…", "Refreshing…")
              ) : error ? (
                updatedClock ? (
                  <>
                    <span>{t("Terakhir", "Last")}</span>
                    <span className="tabular-nums">{updatedClock}</span>
                  </>
                ) : (
                  t("Coba perbarui", "Retry")
                )
              ) : (
                <>
                  <span>{t("Diperbarui otomatis", "Updates live")}</span>
                  {updatedClock && <span className="tabular-nums">· {updatedClock}</span>}
                </>
              )}
            </span>
            <IconRefresh className={`h-3.5 w-3.5 shrink-0 ${refreshing ? "menu-spin" : ""}`} />
          </button>
        )}
      </header>

      {!ticket ? (
        <>
          <section className="ink-card mt-3 px-5 pb-6 pt-5" aria-busy="true" aria-label={headline}>
            <div className="flex items-center justify-between">
              <div className="menu-ink-skeleton h-6 w-28 rounded-full" />
              <div className="menu-ink-skeleton h-6 w-20 rounded-full" />
            </div>
            <div className="mt-6 flex flex-col items-center">
              <MoonSpinner className="h-7 w-7 text-[color:var(--shell-ink-soft)]" />
              <div className="menu-ink-skeleton mt-4 h-6 w-48 rounded-full" />
              <div className="menu-ink-skeleton mt-2 h-4 w-56 rounded-full" />
            </div>
            <div className="mt-6 grid grid-cols-3 gap-2">
              <div className="menu-ink-skeleton h-1.5 rounded-full" />
              <div className="menu-ink-skeleton h-1.5 rounded-full" />
              <div className="menu-ink-skeleton h-1.5 rounded-full" />
            </div>
          </section>
          <section className="glass-card mt-3 space-y-4 p-5" aria-hidden>
            <Skeleton className="h-4 w-32 rounded-full" />
            <div className="flex justify-between gap-4">
              <div className="space-y-2">
                <Skeleton className="h-4 w-40 rounded-full" />
                <Skeleton className="h-3 w-24 rounded-full" />
              </div>
              <Skeleton className="h-4 w-16 rounded-full" />
            </div>
            <div className="flex justify-between gap-4">
              <Skeleton className="h-4 w-32 rounded-full" />
              <Skeleton className="h-4 w-16 rounded-full" />
            </div>
          </section>
        </>
      ) : cancelled ? (
        <section className="glass-card mt-3 px-6 pb-6 pt-6 text-center" aria-live="polite">
          <span className="pill-bad">
            {ticket.status === "refunded" ? t("Dikembalikan", "Refunded") : t("Dibatalkan", "Cancelled")}
          </span>
          {/* No strike-through: the guest may still need to read this number to the cashier. */}
          <p className="mt-3 text-[60px] font-semibold leading-none tabular-nums tracking-[-0.03em] text-[color:var(--ink-soft)]">
            {displayNo}
          </p>
          <p className="ink-faint mt-1.5 text-[13px]">
            {t("Nomor pesanan", "Order number")}
            {placeTag ? ` · ${placeTag}` : ""}
            {placedTime ? ` · ${placedTime}` : ""}
          </p>
          <h1 className="mt-4 text-[20px] font-semibold leading-snug tracking-[-0.015em] text-[color:var(--ink)]">
            {headline}
          </h1>
          <p className="ink-soft mx-auto mt-1.5 max-w-[19rem] text-[14.5px] leading-relaxed">{sub}</p>
        </section>
      ) : (
        <section className="ink-card menu-pass-card mt-2.5 px-5 pb-4 pt-4 text-center" aria-live="polite">
          {(placeTag || placedTime) && (
            <div className="flex items-center justify-center">
              <span className="menu-pass-pill menu-pass-pill-muted">
                {placeTag}
                {placeTag && placedTime ? " · " : ""}
                {placedTime ? <span className="tabular-nums">{placedTime}</span> : ""}
              </span>
            </div>
          )}

          <p className="mt-3 text-[62px] font-semibold leading-none tabular-nums tracking-[-0.03em] text-[color:var(--shell-ink)]">
            {displayNo}
          </p>
          <p className="mt-1 text-[12.5px] font-medium tracking-[0.02em] text-[color:var(--shell-ink-soft)]">
            {t("Nomor pesanan", "Order number")}
          </p>

          <div className="mt-3 flex items-center justify-center gap-2">
            {stage === "waiting" && (
              <MoonSpinner className="h-4 w-4 shrink-0 text-[color:var(--shell-ink)]" />
            )}
            {paid && lastDone && (
              <span
                className="paid-check flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
                style={{ background: "var(--menu-pass-check-bg)", color: "var(--shell-ink)" }}
                aria-hidden
              >
                <IconCheck className="h-3.5 w-3.5" />
              </span>
            )}
            <h1 className="text-[19.5px] font-semibold leading-snug tracking-[-0.015em] text-[color:var(--shell-ink)]">
              {headline}
            </h1>
          </div>
          <p className="mx-auto mt-1 max-w-[19rem] text-[13.5px] leading-snug text-[color:var(--shell-ink-soft)]">
            {sub}
          </p>

          <ol
            className="mt-4 grid gap-2 text-left"
            style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
            aria-label={t("Langkah pesanan", "Order progress")}
          >
            {steps.map((label, i) => {
              const done = i < stepIndex || (lastDone && i === stepIndex);
              const current = !done && i === stepIndex;
              return (
                <li key={label} aria-current={current ? "step" : undefined}>
                  <span
                    className={`block h-1.5 rounded-full ${
                      current ? "menu-step-active" : ""
                    }`}
                    style={
                      current
                        ? undefined
                        : { background: done ? "var(--good)" : "var(--shell-divider)" }
                    }
                  />
                  <span
                    className={`mt-2 flex items-start gap-1 text-[12px] leading-tight ${
                      current
                        ? "font-semibold text-[color:var(--shell-ink)]"
                        : "font-medium text-[color:var(--shell-ink-soft)]"
                    }`}
                  >
                    {done && (
                      <IconCheck className="mt-[1px] h-3 w-3 shrink-0 text-[color:var(--good)]" />
                    )}
                    <span>{label}</span>
                  </span>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {ticket?.revised && !cancelled && !paid && (
        <p role="status" className="notice notice-warn mt-3 text-[13.5px] leading-snug">
          {t(
            "Kasir memperbarui pesananmu. Periksa isi dan totalnya di bawah.",
            "Staff updated your order. Please review the items and total below."
          )}
        </p>
      )}

      {error && (
        <div role="alert" className="notice notice-warn mt-3 flex items-center justify-between gap-2 text-[13.5px] leading-snug">
          <span className="min-w-0 flex-1">{error}</span>
          <button
            type="button"
            onClick={() => void load(true)}
            className="btn-quiet menu-press min-h-[2.75rem] shrink-0 px-3.5 py-1.5 text-[12.5px] font-semibold"
          >
            {t("Coba lagi", "Retry")}
          </button>
        </div>
      )}

      {ticket && (
        <section
          className="glass-card mt-3 overflow-hidden p-0"
          aria-label={t("Isi pesanan", "Order items")}
        >
          <div className="hairline-b flex items-center justify-between px-5 py-2.5">
            <h2 className="text-[12px] font-semibold uppercase tracking-[0.09em] text-[color:var(--ink-soft)]">
              {t("Rincian pesanan", "Order summary")}
            </h2>
            <span className="ink-faint text-[12.5px]">
              <span className="tabular-nums">{formatQty(itemCount, lang)}</span>{" "}
              {isEn ? (itemCount === 1 ? "item" : "items") : "item"}
            </span>
          </div>

          <div>
            {roundGroups.map((grp, gi) => {
              const isAddon = gi > 0;
              const isLatestAddon = isAddon && gi === roundGroups.length - 1;
              const roundTitle = isAddon
                ? t(`Tambahan ${gi}`, `Add-on ${gi}`)
                : t("Pesanan awal", "First order");
              return (
                <div key={grp.round} className={gi > 0 ? "hairline-t" : ""}>
                  {multiRound && (
                    <div className="hairline-b flex items-center justify-between gap-2 bg-[color:var(--surface-inset)] px-5 py-1.5">
                      <span className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--ink-soft)]">
                        {roundTitle}
                      </span>
                      {dineIn && ticket.status === "open" ? (
                        grp.allSent ? (
                          <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-[color:var(--ink)]">
                            <IconCheck className="h-3 w-3 shrink-0" />
                            {t("Dikirim", "Sent")}
                          </span>
                        ) : grp.noneSent ? (
                          hasMixedStatus ? (
                            <span className="pill-warn">
                              {t("Menunggu kasir", "Waiting")}
                            </span>
                          ) : isLatestAddon ? (
                            <span className="pill-warn">{t("Baru", "New")}</span>
                          ) : (
                            <span className="ink-faint text-[11.5px] font-medium">
                              {t("Menunggu kasir", "Waiting")}
                            </span>
                          )
                        ) : null
                      ) : (
                        <span className="ink-faint text-[11.5px] tabular-nums">
                          {formatQty(grp.itemCount, lang)}{" "}
                          {isEn ? (grp.itemCount === 1 ? "item" : "items") : "item"}
                        </span>
                      )}
                    </div>
                  )}
                  <ul>
                    {grp.lines.map((l, i) => (
                      <li
                        key={i}
                        className={`flex items-start justify-between gap-3 px-5 py-2.5 ${
                          i > 0 ? "hairline-t" : ""
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                            <p className="text-[15px] font-semibold leading-snug text-[color:var(--ink)]">
                              {formatQty(l.quantityNum, lang)}× {l.name}
                            </p>
                            {others && l.mine && (
                              <span className="pill-quiet">{t("Kamu", "Yours")}</span>
                            )}
                          </div>
                          {l.modifiers.length > 0 && (
                            <p className="ink-soft mt-0.5 text-[13px] leading-snug">
                              {l.modifiers.join(", ")}
                            </p>
                          )}
                          {l.notes && (
                            <p className="ink-soft mt-1 flex items-center gap-1 text-[13px] leading-snug">
                              <IconNote className="h-3.5 w-3.5 shrink-0 text-[color:var(--ink-faint)]" />
                              <span className="break-words">{l.notes}</span>
                            </p>
                          )}
                          {dineIn &&
                            ticket.status === "open" &&
                            hasMixedStatus &&
                            (!multiRound || grp.hasMixed) && (
                              <div className="mt-1.5">
                                {l.sent ? (
                                  <span className="pill-quiet gap-1 !font-semibold !text-[color:var(--ink)]">
                                    <IconCheck className="h-3 w-3 shrink-0 text-[color:var(--ink)]" />
                                    {t("Dikirim ke dapur/bar", "Sent to bar/kitchen")}
                                  </span>
                                ) : (
                                  <span className="pill-warn">
                                    {t("Menunggu kasir", "Waiting for cashier")}
                                  </span>
                                )}
                              </div>
                            )}
                        </div>
                        <span className="shrink-0 text-[14.5px] font-medium tabular-nums text-[color:var(--ink)]">
                          {formatRupiah(l.lineTotalNum)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>

          {ticket.note && (
            <div className="hairline-t flex items-start gap-2 bg-[color:var(--surface-inset)] px-5 py-2.5 text-[13px] text-[color:var(--ink-soft)]">
              <IconNote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[color:var(--ink-faint)]" />
              <span className="break-words">{ticket.note}</span>
            </div>
          )}

          {hasExtras && (
            <dl className="hairline-t space-y-1 px-5 py-2.5 text-[13px]">
              <div className="flex justify-between gap-3">
                <dt className="ink-soft">Subtotal</dt>
                <dd className="tabular-nums text-[color:var(--ink)]">
                  {formatRupiah(ticket.subtotal)}
                </dd>
              </div>
              {Number(ticket.service_charge) > 0 && (
                <div className="flex justify-between gap-3">
                  <dt className="ink-soft">Service</dt>
                  <dd className="tabular-nums text-[color:var(--ink)]">
                    {formatRupiah(ticket.service_charge)}
                  </dd>
                </div>
              )}
              {Number(ticket.tax_total) > 0 && (
                <div className="flex justify-between gap-3">
                  <dt className="ink-soft">
                    {ticket.tax_label !== undefined || ticket.tax_rate !== undefined
                      ? taxLineLabel(ticket.tax_label, ticket.tax_rate, Boolean(ticket.tax_inclusive), lang)
                      : t("Pajak", "Tax")}
                  </dt>
                  <dd className="tabular-nums text-[color:var(--ink)]">
                    {formatRupiah(ticket.tax_total)}
                  </dd>
                </div>
              )}
              {Number(ticket.rounding) !== 0 && (
                <div className="flex justify-between gap-3">
                  <dt className="ink-soft">{t("Pembulatan", "Rounding")}</dt>
                  <dd className="tabular-nums text-[color:var(--ink)]">
                    {formatRupiah(ticket.rounding)}
                  </dd>
                </div>
              )}
            </dl>
          )}

          <div className="hairline-t flex items-baseline justify-between gap-3 px-5 py-3">
            <span className="ink-soft text-[14px] font-medium">{totalLabel}</span>
            <span
              className={`text-[21px] font-semibold tabular-nums tracking-[-0.02em] ${
                cancelled ? "ink-soft line-through decoration-[1.5px]" : "text-[color:var(--ink)]"
              }`}
            >
              {formatRupiah(ticket.total)}
            </span>
          </div>

          {paid && ticket.receipt_code && (
            <Link
              href={`/struk/${encodeURIComponent(ticket.receipt_code)}`}
              className="hairline-t flex min-h-[3rem] items-center justify-between gap-2 px-5 py-2.5 text-[13.5px] font-medium text-[color:var(--ink)] transition-colors hover:bg-[color:var(--row-hover)] active:bg-[color:var(--row-press)]"
            >
              <span className="flex items-center gap-2">
                <IconReceipt className="h-4 w-4 shrink-0 text-[color:var(--ink-soft)]" />
                <span>{t("Lihat struk digital", "View receipt")}</span>
              </span>
              <IconChevronRight className="h-4 w-4 shrink-0 text-[color:var(--ink-faint)]" />
            </Link>
          )}

          <p className="ink-faint hairline-t flex items-center justify-between gap-2 px-5 py-2.5 text-[12.5px]">
            <span className="truncate">
              {placeTag}
              {ticket.guest_name ? ` · ${ticket.guest_name}` : ""}
            </span>
            {ticket.code && ticket.code !== ticket.order_no && (
              <span className="shrink-0 tabular-nums">Ref {ticket.code}</span>
            )}
          </p>
        </section>
      )}

      {ticket && stage === "pay" && (
        <p className="ink-faint mt-4 text-center text-[12.5px]">
          {t(
            `Simpan halaman ini dan tunjukkan nomor ${displayNo} di kasir.`,
            `Keep this page open and show number ${displayNo} at the counter.`
          )}
        </p>
      )}

      {hasBottomBar && ticket && (
        <div className="menu-bar-fade fixed inset-x-0 bottom-0 z-20 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-8">
          <div className="mx-auto max-w-md">
            {ticket.can_add && dineIn && !paid && !cancelled ? (
              <button
                type="button"
                onClick={() => onAdd(ticket.table_label, ticket.order_no ?? ticket.code)}
                className="btn-accent menu-floating-cta menu-press min-h-[3.5rem] w-full text-[15.5px]"
              >
                <IconPlus className="h-[18px] w-[18px]" />
                <span>{t("Tambah pesanan", "Add more items")}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onAgain}
                className="btn-accent menu-floating-cta menu-press min-h-[3.5rem] w-full text-[15.5px]"
              >
                {t("Pesan lagi", "Order again")}
              </button>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
