"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { IconAlert, IconChevronRight, IconClose, IconLock, IconNote, IconPlugOff, IconPlus, IconReceipt, IconRefresh } from "@/components/icons";
import { EmptyState, Skeleton } from "@/components/ui";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { FormHint } from "@/components/FormHint";
import {
  isTableBill,
  needsSending,
  orderHeading,
  serviceDateLabel,
  serviceLabel,
  sourceLabel,
  clockTime,
  lineSummary,
  minutesSince,
  waitLabel,
  type ActiveLine,
  type ActiveOrder,
} from "@/lib/pos";

type Filter = "all" | "send" | "tables" | "counter";

const FILTERS_ID: { id: Filter; label: string }[] = [
  { id: "all", label: "Semua" },
  { id: "send", label: "Perlu dikirim" },
  { id: "tables", label: "Meja" },
  { id: "counter", label: "Bawa pulang" },
];
const FILTERS_EN: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "send", label: "To send" },
  { id: "tables", label: "Tables" },
  { id: "counter", label: "Takeaway" },
];

const matches = (o: ActiveOrder, f: Filter) =>
  f === "all" || (f === "send" && needsSending(o)) || (f === "tables" && isTableBill(o)) || (f === "counter" && !isTableBill(o));

export type ActiveActions = {
  pay: (o: ActiveOrder) => void;
  resume: (o: ActiveOrder) => void;
  send: (o: ActiveOrder) => Promise<void>;
  cancel: (o: ActiveOrder, reason: string) => Promise<boolean>;
  reprice: (o: ActiveOrder) => Promise<void>;
};

/** "Pesanan aktif" (svc-6, bill-3): every order that is not paid yet — the
 *  tables' open bills, held takeaway orders, and QR orders. An order leaves
 *  this list when it is paid (or cancelled). What needs the cashier first is
 *  anything not yet sent to the Bar/Dapur, so it is marked and filterable. */
export function ActiveOrders({
  orders,
  stale,
  error,
  busyId,
  actions,
  onRetry,
  onNewOrder,
  printSlot,
}: {
  orders: ActiveOrder[] | null;
  stale: boolean;
  error: string | null;
  busyId: string | null;
  actions: ActiveActions;
  onRetry: () => void;
  onNewOrder?: () => void;
  /** prt-4: the order's paper, with recovery. */
  printSlot?: (o: ActiveOrder) => ReactNode;
}) {
  const { isEn, t } = useLang();
  const filters = isEn ? FILTERS_EN : FILTERS_ID;
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 30000);
    return () => clearInterval(id);
  }, []);

  const open = useMemo(() => (orders ?? []).filter((o) => o.payment === "unpaid"), [orders]);
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, send: 0, tables: 0, counter: 0 };
    for (const o of open) for (const f of FILTERS_ID) if (matches(o, f.id)) c[f.id] += 1;
    return c;
  }, [open]);
  const shown = open.filter((o) => matches(o, filter));
  const current = open.find((o) => o.id === selected) ?? null;

  return (
    <div className="grid min-h-0 gap-5 lg:grid-cols-[minmax(0,1fr)_400px]">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="segmented max-w-full overflow-x-auto" role="tablist" aria-label={t("Saring pesanan", "Filter orders")}>
            {filters.map((f) => (
              <button
                key={f.id}
                role="tab"
                aria-selected={filter === f.id}
                onClick={() => setFilter(f.id)}
                className="segmented-item flex min-h-[2.75rem] items-center gap-1.5 whitespace-nowrap"
              >
                {f.label}
                <span
                  className={`tabular-nums ${filter === f.id ? "font-semibold" : "ink-faint"}`}
                  style={f.id === "send" && counts.send > 0 && filter !== f.id ? { color: "var(--warn)" } : undefined}
                >
                  {counts[f.id]}
                </span>
              </button>
            ))}
          </div>
          <SyncStatus stale={stale} error={error} onRetry={onRetry} />
        </div>

        {orders === null ? (
          error ? (
            <div className="glass-card mt-4 px-6 py-10 text-center" role="alert">
              <span
                className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl"
                style={{ background: "var(--bad-bg)", color: "var(--bad)" }}
                aria-hidden
              >
                <IconPlugOff className="h-6 w-6" />
              </span>
              <p className="mt-4 text-[17px] font-semibold tracking-[-0.01em]">{t("Pesanan belum bisa dimuat", "Could not load orders")}</p>
              <p className="ink-soft mx-auto mt-1.5 max-w-sm text-sm leading-relaxed">
                {error}. {t("Pesanan yang sudah masuk tetap aman di server — periksa Wi-Fi lalu coba lagi.", "Existing orders remain safe on the server — check Wi-Fi and try again.")}
              </p>
              <button type="button" onClick={onRetry} className="btn-accent mt-5 min-h-[2.75rem] px-6 py-2.5 text-sm">
                <IconRefresh className="h-4 w-4" />
                {t("Coba lagi", "Try again")}
              </button>
            </div>
          ) : (
            <ul className="glass-card mt-4 overflow-hidden p-0" aria-busy="true">
              {[0, 1, 2, 3].map((i) => (
                <li key={i} className={`flex items-center gap-4 px-5 py-4 ${i > 0 ? "hairline-t" : ""}`}>
                  <div className="w-[8rem] shrink-0 space-y-2">
                    <Skeleton className="h-4 w-24 rounded-lg" />
                    <Skeleton className="h-3 w-16 rounded" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-2">
                    <Skeleton className="h-4 w-36 rounded-lg" />
                    <Skeleton className="h-3 w-48 max-w-full rounded" />
                  </div>
                  <Skeleton className="h-5 w-20 shrink-0 rounded-lg" />
                </li>
              ))}
            </ul>
          )
        ) : shown.length === 0 ? (
          <div className="glass-card mt-4">
            <EmptyState
              icon={<IconReceipt className="h-5 w-5" />}
              title={
                filter === "all"
                  ? t("Tidak ada pesanan yang belum dibayar", "No unpaid orders")
                  : filter === "send"
                    ? t("Semua sudah dikirim", "Everything has been sent")
                    : t(
                        `Tidak ada pesanan ${filters.find((f) => f.id === filter)!.label.toLowerCase()}`,
                        `No ${filters.find((f) => f.id === filter)!.label.toLowerCase()} orders`
                      )
              }
              action={
                filter !== "all" ? (
                  <button type="button" onClick={() => setFilter("all")} className="btn-quiet min-h-[2.75rem] px-5 py-2.5 text-sm">
                    {t("Lihat semua pesanan", "Show all orders")}
                  </button>
                ) : onNewOrder ? (
                  <button type="button" onClick={onNewOrder} className="btn-accent min-h-[2.75rem] px-5 py-2.5 text-sm">
                    <IconPlus className="h-4 w-4" />
                    {t("Buat pesanan baru", "New order")}
                  </button>
                ) : undefined
              }
            >
              {filter === "all"
                ? t(
                    "Tagihan meja, pesanan yang disimpan, dan pesanan QR muncul di sini sampai dibayar.",
                    "Open table bills, held orders, and QR orders stay here until paid."
                  )
                : t("Ganti saringan untuk melihat pesanan lain.", "Switch filters to view other orders.")}
            </EmptyState>
          </div>
        ) : (
          <ul className="glass-card mt-4 overflow-hidden p-0">
            {shown.map((o, i) => (
              <li key={o.id} className={i > 0 ? "hairline-t" : ""}>
                <OrderRow order={o} active={selected === o.id} onOpen={() => setSelected(o.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Detail: a side panel on a wide till, a sheet on a tablet */}
      <aside className="hidden lg:block">
        <div className="glass-card sticky top-[5.5rem] max-h-[calc(100dvh-7rem)] overflow-y-auto p-0">
          {current ? (
            <OrderDetail order={current} busy={busyId === current.id} actions={actions} onClose={() => setSelected(null)} printSlot={printSlot} />
          ) : (
            <div className="flex flex-col items-center px-6 py-14 text-center">
              <span
                className="surface-inset ink-faint flex h-11 w-11 items-center justify-center rounded-2xl"
                style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}
                aria-hidden
              >
                <IconReceipt className="h-5 w-5" />
              </span>
              <p className="mt-3 text-[15px] font-semibold">{t("Pilih pesanan", "Select an order")}</p>
              <p className="ink-soft mt-1 max-w-[16rem] text-sm leading-relaxed">{t("Rincian dan tindakan berikutnya muncul di sini.", "Details and next actions appear here.")}</p>
            </div>
          )}
        </div>
      </aside>
      {current && (
        <div className="sheet-scrim lg:hidden" onClick={() => setSelected(null)}>
          <div className="sheet-panel sm:max-w-lg" onClick={(e) => e.stopPropagation()}>
            <div className="overflow-y-auto">
              <OrderDetail order={current} busy={busyId === current.id} actions={actions} onClose={() => setSelected(null)} printSlot={printSlot} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function SyncStatus({ stale, error, onRetry }: { stale: boolean; error: string | null; onRetry: () => void }) {
  const { t } = useLang();
  if (!error && !stale) {
    return (
      <span className="ink-faint flex items-center gap-1.5 text-[13px]" role="status">
        <span className="h-2 w-2 rounded-full" style={{ background: "var(--good)" }} /> {t("Tersambung", "Connected")}
      </span>
    );
  }
  return (
    <span
      className="inline-flex flex-wrap items-center gap-2 rounded-full py-1 pl-3.5 pr-1.5 text-[13px] font-medium"
      role="status"
      style={{ background: "var(--warn-bg)", color: "var(--warn)" }}
    >
      <span className="h-2 w-2 shrink-0 rounded-full bg-current" aria-hidden />
      <span>
        {error ? t("Koneksi terputus · data mungkin tidak terbaru", "Connection lost · data may be outdated") : t("Memperbarui…", "Updating…")}
      </span>
      {error && (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex min-h-[2rem] items-center gap-1 rounded-full bg-[color:var(--surface)] px-3 py-1 text-xs font-semibold text-[color:var(--ink)] shadow-sm transition-opacity hover:opacity-90"
        >
          <IconRefresh className="h-3.5 w-3.5" />
          {t("Coba lagi", "Retry")}
        </button>
      )}
    </span>
  );
}

function StateBadges({ o }: { o: ActiveOrder }) {
  const { isEn, t } = useLang();
  const fromGuest = o.lines.some((l) => l.from_guest && !l.sent_batch);
  const items = o.lines.filter((l) => !l.sent_batch).reduce((n, l) => n + Number(l.quantity), 0);
  return (
    <>
      {needsSending(o) ? (
        <span className="pill-warn">
          {fromGuest ? t("Pesanan QR · ", "QR order · ") : ""}
          {t("Perlu dikirim", "To send")} · {items} {isEn ? (items === 1 ? "item" : "items") : "item"}
        </span>
      ) : isTableBill(o) ? (
        <span className="pill-quiet">{t("Terkirim", "Sent")}{o.sent_batches > 1 ? ` · ${o.sent_batches}×` : ""}</span>
      ) : null}
      <span className="pill-quiet">{t("Belum dibayar", "Unpaid")}</span>
      {o.price_changes.length > 0 && <span className="pill-warn">{t("Harga berubah", "Price changed")}</span>}
    </>
  );
}

function OrderRow({ order: o, active, onOpen }: { order: ActiveOrder; active: boolean; onOpen: () => void }) {
  const { lang } = useLang();
  const waited = minutesSince(o.placed_at);
  const head = orderHeading(o, lang);
  return (
    <button
      onClick={onOpen}
      aria-current={active}
      className={`list-row-action flex w-full items-center gap-4 px-4 py-3.5 text-left sm:px-5 ${active ? "bg-[color:var(--row-hover)]" : ""}`}
    >
      <div className="w-[8.75rem] shrink-0">
        <p className="whitespace-nowrap text-[17px] font-semibold leading-tight tabular-nums tracking-[-0.015em]">{head.main}</p>
        {head.sub && <p className="ink-soft text-[13px] font-medium tabular-nums">{head.sub}</p>}
        <p className="mt-0.5 flex items-center gap-1">
          <span className="pill-quiet">{sourceLabel(o.source, lang)}</span>
          {o.previous_day && <span className="pill-warn">{serviceDateLabel(o.service_date, lang)}</span>}
        </p>
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-medium">
          {o.guest_name || serviceLabel(o.order_type, lang)}
          {o.guest_name ? <span className="ink-soft font-normal"> · {serviceLabel(o.order_type, lang)}</span> : null}
        </p>
        <p className="ink-soft truncate text-[13px]">{lineSummary(o.lines, 2, lang)}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <StateBadges o={o} />
        </div>
      </div>
      <div className="shrink-0 text-right">
        <p className="text-[15px] font-semibold tabular-nums">{formatRupiah(o.total)}</p>
        <p className="ink-faint text-xs tabular-nums">
          {clockTime(o.placed_at, lang)} · {waitLabel(waited, lang)}
        </p>
      </div>
      <span className="ink-faint row-chevron hidden sm:block">
        <IconChevronRight className="h-4 w-4" />
      </span>
    </button>
  );
}

function LineRow({ l }: { l: ActiveLine }) {
  return (
    <li className="hairline-b flex items-start gap-3 py-2.5">
      <span className="w-8 shrink-0 text-[15px] font-semibold tabular-nums">{Number(l.quantity)}×</span>
      <div className="min-w-0 flex-1">
        <p className="text-[15px] font-medium leading-snug">
          {l.name}
          {l.size ? <span className="font-normal"> · {l.size}</span> : null}
          {l.from_guest && !l.sent_batch && <span className="pill-warn ml-1.5 align-middle text-[11px]">QR{l.guest_name ? ` · ${l.guest_name}` : ""}</span>}
        </p>
        {l.modifiers.length > 0 && <p className="ink-soft text-[13px]">{l.modifiers.join(", ")}</p>}
        {l.notes && (
          <p className="flex items-center gap-1 text-[13px]" style={{ color: "var(--warn)" }}>
            <IconNote className="h-3.5 w-3.5 shrink-0" /> {l.notes}
          </p>
        )}
      </div>
      {l.line_total && <span className="shrink-0 text-sm tabular-nums">{formatRupiah(l.line_total)}</span>}
    </li>
  );
}

function OrderDetail({
  order: o,
  busy,
  actions,
  onClose,
  printSlot,
}: {
  order: ActiveOrder;
  busy: boolean;
  actions: ActiveActions;
  onClose: () => void;
  printSlot?: (o: ActiveOrder) => ReactNode;
}) {
  const { lang, isEn, t } = useLang();
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");
  useEffect(() => {
    setCancelling(false);
    setReason("");
  }, [o.id]);
  const head = orderHeading(o, lang);
  const unsent = o.lines.filter((l) => !l.sent_batch);
  const sent = o.lines.filter((l) => l.sent_batch);
  const batches = Array.from(new Set(sent.map((l) => l.sent_batch as number))).sort((a, b) => a - b);
  const table = isTableBill(o);
  const reasonNeeded = o.sent_batches > 0;
  const unsentTotal = unsent.reduce((n, l) => n + Number(l.quantity), 0);

  return (
    <div className="px-5 pb-5 pt-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[28px] font-semibold leading-none tabular-nums tracking-[-0.025em]">{head.main}</p>
          {head.sub && <p className="mt-1 text-[15px] font-medium tabular-nums">{head.sub}</p>}
          <p className="ink-soft mt-1.5 text-[13px]">
            {sourceLabel(o.source, lang)} · {serviceLabel(o.order_type, lang)}
            {o.guest_name ? ` · ${o.guest_name}` : ""}
            {o.previous_day ? ` · ${t("dari", "from")} ${serviceDateLabel(o.service_date, lang)}` : ""}
          </p>
          <p className="ink-faint text-[13px] tabular-nums">
            {t("Dibuka", "Opened")} {clockTime(o.placed_at, lang)} · {waitLabel(minutesSince(o.placed_at), lang)}
            {minutesSince(o.placed_at) >= 1 ? t(" lalu", " ago") : ""}
          </p>
        </div>
        <button onClick={onClose} aria-label={t("Tutup rincian", "Close details")} className="icon-btn ink-soft -mr-2 h-10 w-10 shrink-0 rounded-full">
          <IconClose className="h-5 w-5" />
        </button>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5">
        <StateBadges o={o} />
      </div>

      {o.price_changes.length > 0 && (
        <div className="notice notice-warn mt-4 text-sm" role="alert">
          <p className="flex items-center gap-1.5 font-semibold">
            <IconAlert className="h-4 w-4" /> {t("Harga berubah sejak dipesan", "Prices changed since ordering")}
          </p>
          <ul className="mt-1 space-y-0.5">
            {o.price_changes.map((ch, i) => (
              <li key={i} className="tabular-nums">
                {ch.name}: {ch.now === null ? t("sudah tidak tersedia", "no longer available") : `${formatRupiah(ch.was ?? 0)} → ${formatRupiah(ch.now)}`}
              </li>
            ))}
          </ul>
          <p className="mt-1">{t("Konfirmasi ke pelanggan, lalu perbarui sebelum dibayar.", "Confirm with the customer, then update before payment.")}</p>
          {o.price_changes.every((ch) => ch.now !== null) ? (
            <button onClick={() => actions.reprice(o)} disabled={busy} className="btn-quiet mt-2 px-4 py-2 text-sm">
              {t("Perbarui ke harga sekarang", "Update to current prices")}
            </button>
          ) : (
            <button onClick={() => actions.resume(o)} disabled={busy} className="btn-quiet mt-2 px-4 py-2 text-sm">
              {t("Ubah pesanan", "Edit order")}
            </button>
          )}
        </div>
      )}

      {unsent.length > 0 && (
        <>
          <p className="mt-4 pb-1 text-[12px] font-semibold uppercase tracking-[0.04em]" style={table ? { color: "var(--warn)" } : undefined}>
            {table ? t("Belum dikirim", "Not sent yet") : t("Pesanan", "Order")}
          </p>
          <ul className="hairline-t">
            {unsent.map((l, i) => (
              <LineRow key={l.uid ?? `u${i}`} l={l} />
            ))}
          </ul>
        </>
      )}
      {batches.map((b) => (
        <div key={b}>
          <p className="ink-faint mt-4 flex items-center gap-1 pb-1 text-[12px] font-semibold uppercase tracking-[0.04em]">
            <IconLock className="h-3 w-3" /> {b === 1 ? t("Kiriman pertama", "First batch") : t(`Tambahan ${b - 1}`, `Add-on ${b - 1}`)}
          </p>
          <ul className="hairline-t">
            {sent
              .filter((l) => l.sent_batch === b)
              .map((l, i) => (
                <LineRow key={l.uid ?? `s${b}-${i}`} l={l} />
              ))}
          </ul>
        </div>
      ))}
      {o.cancelled_lines.length > 0 && (
        <div className="mt-4">
          <p className="ink-faint pb-1 text-[12px] font-semibold uppercase tracking-[0.04em]">{t("Dibatalkan", "Cancelled")}</p>
          <ul className="space-y-1">
            {o.cancelled_lines.map((c, i) => (
              <li key={i} className="ink-soft text-[13px]">
                <span className="line-through decoration-1">
                  {Number(c.quantity)}× {c.name}
                  {c.size ? ` · ${c.size}` : ""}
                </span>{" "}
                — {c.reason} · {clockTime(c.at, lang)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {o.note && <p className="ink-soft mt-2 text-sm">{t("Catatan:", "Note:")} {o.note}</p>}
      {printSlot && o.print_jobs.length > 0 && printSlot(o)}
      <div className="mt-3 flex items-baseline justify-between">
        <span className="ink-soft text-sm">{table ? t("Total tagihan sementara", "Estimated table bill") : t("Total sementara", "Estimated total")}</span>
        <span className="text-[22px] font-semibold tabular-nums">{formatRupiah(o.total)}</span>
      </div>
      {/* till-8: say plainly why it is not final — the price is taken at payment. */}
      <p className="ink-faint text-right text-xs">{t("Belum dibayar · dihitung ulang saat dibayar", "Unpaid · recalculated at checkout")}</p>

      <div className="mt-4 space-y-2">
        {cancelling ? (
          <div className="surface-inset rounded-2xl p-3">
            <label className="text-sm font-medium" htmlFor={`cancel-${o.id}`}>
              {t("Alasan batal", "Cancellation reason")}{reasonNeeded ? "" : t(" (opsional)", " (optional)")}
            </label>
            <input
              id={`cancel-${o.id}`}
              autoFocus
              value={reason}
              onChange={(e) => setReason(e.target.value.slice(0, 200))}
              className="field mt-1.5 text-sm"
              placeholder={t("mis. tamu tidak jadi", "e.g. guest changed mind")} aria-required={reasonNeeded}
            />
            <p className="ink-soft mt-1.5 text-xs">
              {reasonNeeded
                ? t(
                    "Sebagian sudah dikirim: bar/dapur mendapat slip BATAL dengan alasan ini. Belum dibayar, jadi tidak ada stok atau uang yang dikembalikan.",
                    "Some items were already sent: bar/kitchen gets a VOID slip with this reason. Unpaid, so no stock or cash is refunded."
                  )
                : t(
                    "Belum dibayar, jadi tidak ada stok atau uang yang dikembalikan.",
                    "Unpaid, so no stock or cash is refunded."
                  )}
            </p>
            <div className="mt-2 flex gap-2">
              <button onClick={() => setCancelling(false)} className="btn-quiet flex-1 py-2.5 text-sm">
                {t("Kembali", "Back")}
              </button>
              <button
                onClick={async () => {
                  if (await actions.cancel(o, reason.trim())) setCancelling(false);
                }}
                disabled={busy || (reasonNeeded && !reason.trim())}
                className="btn-danger flex-1 py-2.5 text-sm"
              >
                {t("Batalkan pesanan", "Cancel order")}
              </button>
            </div>
            <FormHint
              missing={
                reasonNeeded && !reason.trim()
                  ? t("Tulis alasannya — bar/dapur membacanya di slip BATAL", "Enter a reason — bar/kitchen sees it on the VOID slip")
                  : null
              }
            />
          </div>
        ) : (
          <>
            {needsSending(o) ? (
              <>
                <button onClick={() => void actions.send(o)} disabled={busy} className="btn-accent w-full py-3.5 text-base">
                  {t("Kirim ke dapur/bar", "Send to bar/kitchen")} · {unsentTotal} {isEn ? (unsentTotal === 1 ? "item" : "items") : "item"}
                </button>
                <button onClick={() => actions.pay(o)} disabled={busy || o.price_changes.length > 0} className="btn-quiet w-full py-3 text-sm">
                  {t("Bayar", "Pay")} {formatRupiah(o.total)}
                </button>
              </>
            ) : (
              <button onClick={() => actions.pay(o)} disabled={busy || o.price_changes.length > 0} className="btn-accent w-full py-3.5 text-base">
                {t("Bayar", "Pay")} {formatRupiah(o.total)}
              </button>
            )}
            <div className="flex gap-2">
              <button onClick={() => actions.resume(o)} disabled={busy} className="btn-quiet min-h-[2.75rem] flex-1 py-2.5 text-sm">
                {/* till-3: adding is the common case (a family orders more drinks), for a
                    table and for anything else not yet paid; removing is still possible. */}
                {t("Tambah / ubah", "Add / edit")}
              </button>
              <button onClick={() => setCancelling(true)} disabled={busy} className="btn-quiet min-h-[2.75rem] flex-1 py-2.5 text-sm">
                {t("Batalkan", "Cancel")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
