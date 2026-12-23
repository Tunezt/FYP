"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconAlert, IconChevronRight, IconClose, IconLock, IconNote } from "@/components/icons";
import { SlideIndicator } from "@/components/motion";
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

const CANCEL_REASONS_ID = ["Tamu tidak jadi", "Salah pesan", "Pesanan ganda"];
const CANCEL_REASONS_EN = ["Guest cancelled", "Wrong order", "Duplicate order"];

const matches = (o: ActiveOrder, f: Filter) =>
  f === "all" || (f === "send" && needsSending(o)) || (f === "tables" && isTableBill(o)) || (f === "counter" && !isTableBill(o));

export type ActiveActions = {
  pay: (o: ActiveOrder) => void;
  resume: (o: ActiveOrder) => void;
  send: (o: ActiveOrder) => Promise<void>;
  cancel: (o: ActiveOrder, reason: string) => Promise<string | null>;
  reprice: (o: ActiveOrder) => Promise<void>;
};

/** "Pesanan aktif" (svc-6, bill-3): every order that is not paid yet — the
 *  tables' open bills, held takeaway orders, and QR orders. */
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
  printSlot?: (o: ActiveOrder) => ReactNode;
}) {
  const { isEn, t } = useLang();
  const filters = isEn ? FILTERS_EN : FILTERS_ID;
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [isWide, setIsWide] = useState(true);
  const [, tick] = useState(0);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const sync = () => setIsWide(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 30000);
    return () => clearInterval(id);
  }, []);

  const open = useMemo(() => (orders ?? []).filter((o) => o.payment === "unpaid"), [orders]);
  const openSum = useMemo(() => open.reduce((s, o) => s + Number(o.total || 0), 0), [open]);
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, send: 0, tables: 0, counter: 0 };
    for (const o of open) for (const f of FILTERS_ID) if (matches(o, f.id)) c[f.id] += 1;
    return c;
  }, [open]);
  const shown = open.filter((o) => matches(o, filter));
  const current = open.find((o) => o.id === selected) ?? null;

  return (
    <div className="grid min-h-0 gap-4 lg:grid-cols-[minmax(0,1fr)_410px] xl:grid-cols-[minmax(0,1fr)_430px]">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="segmented has-slide max-w-full overflow-x-auto" role="tablist" aria-label={t("Saring pesanan", "Filter orders")}>
            <SlideIndicator className="segmented-thumb" watch={`${filter}-${counts.all}-${counts.send}-${isEn}`} />
            {filters.map((f) => {
              const active = filter === f.id;
              return (
                <button
                  key={f.id}
                  role="tab"
                  aria-selected={active}
                  data-slide-active={active || undefined}
                  onClick={() => setFilter(f.id)}
                  className="segmented-item flex min-h-[2.75rem] items-center gap-1.5 whitespace-nowrap px-3.5"
                >
                  {f.label}
                  {f.id === "send" && counts.send > 0 ? (
                    <span className="pill-warn px-2 py-0.5 tabular-nums">{counts.send}</span>
                  ) : (
                    <span className={`tabular-nums ${active ? "font-semibold" : "ink-soft"}`}>{counts[f.id]}</span>
                  )}
                </button>
              );
            })}
          </div>
          <SyncStatus stale={stale} error={error} onRetry={onRetry} />
        </div>

        {orders === null ? (
          error ? (
            <div className="glass-card pos-pane mt-3.5 px-6 py-10 text-center">
              <p className="text-[17px] font-semibold">{t("Pesanan belum bisa dimuat", "Could not load orders")}</p>
              <p className="ink-soft mt-1 text-sm">{error}</p>
              <button onClick={onRetry} className="btn-quiet mt-4 min-h-[2.75rem] px-5 py-2.5 text-sm">
                {t("Coba lagi", "Try again")}
              </button>
            </div>
          ) : (
            <ul className="mt-3.5 space-y-2" aria-busy>
              {Array.from({ length: 4 }).map((_, i) => (
                <li key={i} className="glass-card pos-pane skeleton h-[5.25rem]" />
              ))}
            </ul>
          )
        ) : shown.length === 0 ? (
          <div className="glass-card pos-pane mt-3.5 px-6 py-14 text-center">
            <p className="text-[17px] font-semibold">
              {filter === "all"
                ? t("Tidak ada pesanan yang belum dibayar", "No unpaid orders")
                : filter === "send"
                  ? t("Semua sudah dikirim", "Everything has been sent")
                  : t(
                      `Tidak ada pesanan ${filters.find((f) => f.id === filter)!.label.toLowerCase()}`,
                      `No ${filters.find((f) => f.id === filter)!.label.toLowerCase()} orders`
                    )}
            </p>
            <p className="ink-soft mx-auto mt-1 max-w-sm text-sm">
              {filter === "all"
                ? t(
                    "Tagihan meja, pesanan yang disimpan, dan pesanan QR muncul di sini sampai dibayar.",
                    "Open table bills, held orders, and QR orders stay here until paid."
                  )
                : t("Ganti saringan untuk melihat pesanan lain.", "Switch filters to view other orders.")}
            </EmptyState>
          </div>
        ) : (
          <ul className="glass-card pos-pane mt-3.5 overflow-hidden p-0">
            {shown.map((o, i) => (
              <li key={o.id} className={i > 0 ? "hairline-t" : ""}>
                <OrderRow order={o} active={selected === o.id} onOpen={() => setSelected(o.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Detail: pinned right pane with fixed header and action footer */}
      {isWide ? (
        <aside className="hidden lg:block">
          <div className="glass-card pos-pane sticky top-[4.25rem] flex h-[calc(100dvh-5rem)] flex-col overflow-hidden p-0 xl:top-[4.5rem] xl:h-[calc(100dvh-5.25rem)]">
            {current ? (
              <OrderDetail key={current.id} order={current} busy={busyId === current.id} actions={actions} onClose={() => setSelected(null)} printSlot={printSlot} />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
                <p className="text-[16px] font-semibold">{t("Pilih pesanan", "Select an order")}</p>
                <p className="ink-soft mt-1 max-w-[16rem] text-sm">
                  {t("Rincian item, pengiriman ke dapur/bar, dan pembayaran muncul di sini.", "Items, send to bar/kitchen, and checkout appear here.")}
                </p>
                {open.length > 0 && (
                  <div className="surface-inset mt-5 w-full max-w-[16.5rem] rounded-2xl px-4 py-3 text-center tabular-nums">
                    <p className="ink-soft text-[12px] font-medium">
                      {isEn
                        ? `${open.length} unpaid ${open.length === 1 ? "order" : "orders"} open`
                        : `${open.length} pesanan belum dibayar`}
                    </p>
                    <p className="mt-0.5 text-[22px] font-semibold tracking-[-0.02em]">{formatRupiah(openSum)}</p>
                    {counts.send > 0 && (
                      <p className="mt-1 text-[12px] font-semibold" style={{ color: "var(--warn)" }}>
                        {isEn
                          ? `${counts.send} waiting to send`
                          : `${counts.send} perlu dikirim ke dapur/bar`}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      ) : current ? (
        <div className="sheet-scrim lg:hidden" onClick={() => setSelected(null)}>
          <div role="dialog" aria-modal="true" aria-label={t("Rincian pesanan", "Order details")} className="sheet-panel h-[86dvh] sm:max-w-lg" onClick={(e) => e.stopPropagation()}>
            <OrderDetail key={current.id} order={current} busy={busyId === current.id} actions={actions} onClose={() => setSelected(null)} printSlot={printSlot} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SyncStatus({ stale, error, onRetry }: { stale: boolean; error: string | null; onRetry: () => void }) {
  const { t } = useLang();
  if (!error && !stale) {
    return (
      <span className="ink-soft flex items-center gap-1.5 text-[13px] font-medium" role="status">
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
        <button onClick={onRetry} className="inline-flex min-h-[2.75rem] items-center rounded-xl px-3 text-[13px] font-semibold underline underline-offset-2">
          {t("Coba lagi", "Retry")}
        </button>
      )}
    </span>
  );
}

function StateBadges({ o, showSource = false }: { o: ActiveOrder; showSource?: boolean }) {
  const { lang, isEn, t } = useLang();
  const fromGuest = o.lines.some((l) => l.from_guest && !l.sent_batch);
  const items = o.lines.filter((l) => !l.sent_batch).reduce((n, l) => n + Number(l.quantity), 0);
  return (
    <>
      {showSource && <span className="pill-quiet">{sourceLabel(o.source, lang)}</span>}
      {needsSending(o) ? (
        <span className="pill-warn">
          {fromGuest ? t("QR · ", "QR · ") : ""}
          {t("Perlu dikirim", "To send")} · {items} {isEn ? (items === 1 ? "item" : "items") : "item"}
        </span>
      ) : isTableBill(o) ? (
        <span className="pill-good">
          {t("Terkirim", "Sent")}
          {o.sent_batches > 1 ? ` · ${o.sent_batches}×` : ""}
        </span>
      ) : (
        <span className="pill-quiet">{t("Disimpan", "Held")}</span>
      )}
      <span className="pill-quiet">{t("Belum dibayar", "Unpaid")}</span>
      {o.price_changes.length > 0 && <span className="pill-warn">{t("Harga berubah", "Price changed")}</span>}
      {o.previous_day && <span className="pill-warn">{serviceDateLabel(o.service_date, lang)}</span>}
    </>
  );
}

function OrderRow({ order: o, active, onOpen }: { order: ActiveOrder; active: boolean; onOpen: () => void }) {
  const { lang } = useLang();
  const waited = minutesSince(o.placed_at);
  const urgent = needsSending(o) && waited >= 10;
  const head = orderHeading(o, lang);
  return (
    <button
      onClick={onOpen}
      aria-current={active}
      className="list-row-action pos-active-row mx-0 flex min-h-[5.25rem] w-full items-center gap-3.5 rounded-none px-4 py-3.5 text-left sm:px-5"
    >
      <div className="w-[6.5rem] shrink-0 xl:w-[7.25rem]">
        <p className="whitespace-nowrap text-[17px] font-semibold leading-tight tabular-nums tracking-[-0.015em]">{head.main}</p>
        {head.sub && <p className="ink-soft mt-0.5 text-[12.5px] font-medium tabular-nums">{head.sub}</p>}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-semibold">
          {o.guest_name || serviceLabel(o.order_type, lang)}
          {o.guest_name ? <span className="ink-soft font-normal"> · {serviceLabel(o.order_type, lang)}</span> : null}
        </p>
        <p className="ink-soft mt-0.5 truncate text-[13px]">{lineSummary(o.lines, 2, lang)}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <StateBadges o={o} showSource={o.source === "menu" && !needsSending(o)} />
        </div>
      </div>
      <div className="shrink-0 text-right">
        <p className="text-[16px] font-semibold tabular-nums">{formatRupiah(o.total)}</p>
        <p
          className={`mt-0.5 text-[12.5px] tabular-nums ${urgent ? "font-semibold" : "ink-soft"}`}
          style={urgent ? { color: "var(--warn)" } : undefined}
        >
          {clockTime(o.placed_at, lang)} · {waitLabel(waited, lang)}
        </p>
      </div>
      <span className={`row-chevron row-chevron-go hidden sm:block ${active ? "!text-[color:var(--ink)]" : ""}`}>
        <IconChevronRight className="h-4 w-4" />
      </span>
    </button>
  );
}

function LineRow({ l }: { l: ActiveLine }) {
  return (
    <li className="hairline-b flex items-start gap-2.5 py-2.5 last:border-b-0">
      <span className="surface-inset mt-0.5 flex h-6 w-7 shrink-0 items-center justify-center rounded-md text-[12.5px] font-semibold tabular-nums">
        {Number(l.quantity)}×
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[14.5px] font-semibold leading-snug">
          {l.name}
          {l.size ? <span className="font-normal"> · {l.size}</span> : null}
          {l.from_guest && !l.sent_batch && (
            <span className="pill-warn ml-1.5 align-middle">QR{l.guest_name ? ` · ${l.guest_name}` : ""}</span>
          )}
        </p>
        {l.modifiers.length > 0 && <p className="ink-soft text-[12.5px] leading-snug">{l.modifiers.join(", ")}</p>}
        {l.notes && (
          <p className="mt-0.5 flex items-center gap-1 text-[12.5px] font-medium" style={{ color: "var(--warn)" }}>
            <IconNote className="h-3.5 w-3.5 shrink-0" /> {l.notes}
          </p>
        )}
      </div>
      {l.line_total && <span className="shrink-0 text-[14px] font-semibold tabular-nums">{formatRupiah(l.line_total)}</span>}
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
  const [attemptedCancel, setAttemptedCancel] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const reasonRef = useRef<HTMLInputElement>(null);

  const head = orderHeading(o, lang);
  const unsent = o.lines.filter((l) => !l.sent_batch);
  const sent = o.lines.filter((l) => l.sent_batch);
  const batches = Array.from(new Set(sent.map((l) => l.sent_batch as number))).sort((a, b) => a - b);
  const table = isTableBill(o);
  const reasonNeeded = o.sent_batches > 0;
  const unsentTotal = unsent.reduce((n, l) => n + Number(l.quantity), 0);
  const waited = minutesSince(o.placed_at);
  const cancelReasons = isEn ? CANCEL_REASONS_EN : CANCEL_REASONS_ID;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="hairline-b px-5 pb-3.5 pt-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h2 className="text-[26px] font-semibold leading-none tabular-nums tracking-[-0.025em]">{head.main}</h2>
              {o.guest_name && <span className="pill-quiet min-w-0 truncate" title={o.guest_name}>{o.guest_name}</span>}
            </div>
            {head.sub && <p className="ink-soft mt-1 text-[14px] font-medium tabular-nums">{head.sub}</p>}
            <p
              className={`mt-1 text-[12.5px] tabular-nums ${needsSending(o) && waited >= 10 ? "font-semibold" : "ink-soft"}`}
              style={needsSending(o) && waited >= 10 ? { color: "var(--warn)" } : undefined}
            >
              {t("Dibuka", "Opened")} {clockTime(o.placed_at, lang)} · {waitLabel(waited, lang)}
              {waited >= 1 ? t(" lalu", " ago") : ""}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label={t("Tutup rincian", "Close details")} className="icon-btn ink-soft -mr-1.5 -mt-1 h-11 w-11 shrink-0 rounded-full">
            <IconClose className="h-5 w-5" />
          </button>
        </div>
        {/* Toast-Now check metadata chips */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <StateBadges o={o} showSource={false} />
          <span className="pill-quiet">{serviceLabel(o.order_type, lang)}</span>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3.5">
        {o.price_changes.length > 0 && (
          <div className="notice notice-warn mb-3 text-sm" role="alert">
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
              <button onClick={() => actions.reprice(o)} disabled={busy} className="btn-quiet mt-2 min-h-[2.75rem] px-4 py-2 text-sm">
                {t("Perbarui ke harga sekarang", "Update to current prices")}
              </button>
            ) : (
              <button onClick={() => actions.resume(o)} disabled={busy} className="btn-quiet mt-2 min-h-[2.75rem] px-4 py-2 text-sm">
                {t("Ubah pesanan", "Edit order")}
              </button>
            )}
          </div>
        )}

        {unsent.length > 0 && (
          <div>
            <p className="pb-1 text-[12px] font-semibold uppercase tracking-[0.05em]" style={table ? { color: "var(--warn)" } : { color: "var(--ink-soft)" }}>
              {table ? t("Belum dikirim ke dapur/bar", "Waiting to send") : t("Item pesanan", "Order items")}
            </p>
            <ul className="hairline-t">
              {unsent.map((l, i) => (
                <LineRow key={l.uid ?? `u${i}`} l={l} />
              ))}
            </ul>
          </div>
        )}
        {batches.map((b) => (
          <div key={b} className="mt-3">
            <p className="ink-soft flex items-center gap-1 pb-1 text-[12px] font-semibold uppercase tracking-[0.05em]">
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
          <div className="mt-3">
            <p className="ink-soft pb-1 text-[12px] font-semibold uppercase tracking-[0.05em]">{t("Dibatalkan", "Cancelled")}</p>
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
        {o.note && <p className="ink-soft mt-2.5 text-sm">{t("Catatan:", "Note:")} {o.note}</p>}
        {printSlot && o.print_jobs.length > 0 && printSlot(o)}
      </div>

      <footer className="hairline-t px-5 pb-4 pt-3">
        <div className="flex items-baseline justify-between gap-3">
          <div>
            <span className="text-[14px] font-semibold">{table ? t("Total sementara", "Estimated bill") : t("Total sementara", "Estimated total")}</span>
            <p className="ink-soft text-[12px]">{t("Belum dibayar · dihitung ulang saat bayar", "Unpaid · recalculated at checkout")}</p>
          </div>
          <span className="text-[24px] font-semibold leading-none tabular-nums tracking-[-0.02em]">{formatRupiah(o.total)}</span>
        </div>

        <div className="mt-3 space-y-2">
          {cancelling ? (
            <div className="surface-inset rounded-2xl p-3">
              <label className="text-sm font-semibold" htmlFor={`cancel-${o.id}`}>
                {t("Alasan batal", "Cancellation reason")}
                {reasonNeeded ? "" : <span className="ink-soft font-normal">{t(" (opsional)", " (optional)")}</span>}
              </label>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {cancelReasons.map((r) => (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={reason === r}
                    onClick={() => {
                      setReason(r);
                      setAttemptedCancel(false);
                    }}
                    className="choice-chip min-h-[2.75rem] px-3 text-[13px]"
                  >
                    {r}
                  </button>
                ))}
              </div>
              <input
                ref={reasonRef}
                id={`cancel-${o.id}`}
                autoFocus
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value.slice(0, 200));
                  setAttemptedCancel(false);
                }}
                className="field mt-2 h-11 rounded-xl text-sm"
                placeholder={t("Atau tulis alasan lain…", "Or enter another reason…")}
                aria-required={reasonNeeded}
                aria-invalid={(attemptedCancel && reasonNeeded && !reason.trim()) || undefined}
                data-invalid={(attemptedCancel && reasonNeeded && !reason.trim()) || undefined}
              />
              <p className="ink-soft mt-1.5 text-xs leading-snug">
                {reasonNeeded
                  ? t(
                      "Sebagian sudah dikirim: bar/dapur mendapat slip BATAL dengan alasan ini. Belum dibayar, jadi tidak ada uang yang dikembalikan.",
                      "Some items were already sent: bar/kitchen gets a VOID slip with this reason. Unpaid, so no cash is refunded."
                    )
                  : t(
                      "Belum dibayar, jadi tidak ada stok atau uang yang dikembalikan.",
                      "Unpaid, so no stock or cash is refunded."
                    )}
              </p>
              {cancelError && <p role="alert" className="notice notice-bad mt-2 text-sm">{cancelError}</p>}
              <div className="mt-2.5 flex gap-2">
                <button type="button" disabled={busy} onClick={() => setCancelling(false)} className="btn-quiet min-h-[2.75rem] shrink-0 px-5 py-2 text-sm">
                  {t("Kembali", "Back")}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (reasonNeeded && !reason.trim()) {
                      setAttemptedCancel(true);
                      reasonRef.current?.focus();
                      return;
                    }
                    setCancelError(null);
                    const error = await actions.cancel(o, reason.trim());
                    if (error) setCancelError(error);
                    else setCancelling(false);
                  }}
                  disabled={busy}
                  aria-disabled={(reasonNeeded && !reason.trim()) || undefined}
                  className="pos-btn-danger-solid min-h-[2.75rem] flex-1 whitespace-nowrap px-4 py-2 text-sm"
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
                className={attemptedCancel ? "!font-semibold !text-[color:var(--bad)]" : ""}
              />
            </div>
          ) : (
            <>
              {needsSending(o) ? (
                <>
                  <button type="button" onClick={() => void actions.send(o)} disabled={busy} className="btn-accent min-h-[3.25rem] w-full text-base">
                    {t("Kirim ke dapur/bar", "Send to bar/kitchen")} · {unsentTotal} {isEn ? (unsentTotal === 1 ? "item" : "items") : "item"}
                  </button>
                  <button type="button" onClick={() => actions.pay(o)} disabled={busy || o.price_changes.length > 0} className="btn-quiet min-h-[3rem] w-full text-sm font-semibold">
                    {t("Bayar", "Pay")} {formatRupiah(o.total)}
                  </button>
                </>
              ) : (
                <button type="button" onClick={() => actions.pay(o)} disabled={busy || o.price_changes.length > 0} className="btn-accent min-h-[3.25rem] w-full text-base">
                  {t("Bayar", "Pay")} {formatRupiah(o.total)}
                </button>
              )}
              <div className="flex gap-2">
                <button type="button" onClick={() => actions.resume(o)} disabled={busy} className="btn-quiet min-h-[2.75rem] flex-1 py-2 text-sm">
                  {t("Tambah / ubah", "Add / edit")}
                </button>
                <button type="button" onClick={() => {
                  setCancelError(null);
                  setAttemptedCancel(false);
                  setCancelling(true);
                }} disabled={busy} className="btn-danger min-h-[2.75rem] flex-1 py-2 text-sm">
                  {t("Batalkan", "Cancel")}
                </button>
              </div>
            </>
          )}
        </div>
      </footer>
    </div>
  );
}
