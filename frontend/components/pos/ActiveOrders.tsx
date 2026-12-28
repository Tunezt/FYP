"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconAlert, IconCheck, IconClock, IconClose } from "@/components/icons";
import { Figure, FreeOutNote, Hint, orderTitle, Sheet, SheetBody } from "@/components/pos/parts";
import { Arriving } from "@/components/taps";
import { PosPhoto } from "@/components/pos/PosPhoto";
import { formatRupiah } from "@/lib/format";
import { useEscape } from "@/lib/hooks";
import { useLang } from "@/lib/i18n";
import {
  isTableBill,
  needsSending,
  orderHeading,
  serviceDateLabel,
  serviceLabel,
  sourceLabel,
  clockTime,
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
  send: (o: ActiveOrder, pin?: string) => Promise<void>;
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
  printSlot,
  notice,
}: {
  orders: ActiveOrder[] | null;
  stale: boolean;
  error: string | null;
  busyId: string | null;
  actions: ActiveActions;
  onRetry: () => void;
  printSlot?: (o: ActiveOrder) => ReactNode;
  /** What just happened, for the opened order of a narrow till. */
  notice?: ReactNode;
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
  const drawerRef = useRef<HTMLDivElement>(null);
  useEscape(!isWide && !!current, () => setSelected(null), drawerRef);

  return (
    <main className="till-body">
      <div className="till-scroll till-scroll-under till-pad pb-6">
        <div className="till-stick sticky top-0 z-10 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 bg-[color:var(--canvas)] pb-3 pt-4">
          <div className="flex flex-wrap gap-2" role="tablist" aria-label={t("Saring pesanan", "Filter orders")}>
            {filters.map((f) => (
              <button key={f.id} type="button" role="tab" aria-selected={filter === f.id} onClick={() => setFilter(f.id)} className="till-btn till-chip">
                {f.label}
                <span className="tabular-nums">{counts[f.id]}</span>
              </button>
            ))}
          </div>
          <SyncStatus stale={stale} error={error} onRetry={onRetry} />
        </div>

        {orders === null ? (
          error ? (
            <div className="px-6 py-20 text-center">
              <p className="text-[20px] font-bold">{t("Pesanan belum bisa dimuat", "Could not load orders")}</p>
              <p className="ink-soft mt-1.5 text-[16px] font-medium">{error}</p>
              <button type="button" onClick={onRetry} className="till-btn mt-5">
                {t("Coba lagi", "Try again")}
              </button>
            </div>
          ) : (
            <ul className="space-y-3" aria-busy>
              {Array.from({ length: 4 }).map((_, i) => (
                <li key={i} className="till-skeleton h-[8.25rem] !rounded-[1.25rem]" />
              ))}
            </ul>
          )
        ) : shown.length === 0 ? (
          <div className="px-6 py-20 text-center">
            <p className="text-[20px] font-bold tracking-[-0.015em]">
              {filter === "all"
                ? t("Tidak ada pesanan yang belum dibayar", "No unpaid orders")
                : filter === "send"
                  ? t("Semua sudah dikirim", "Everything has been sent")
                  : t(
                      `Tidak ada pesanan ${filters.find((f) => f.id === filter)!.label.toLowerCase()}`,
                      `No ${filters.find((f) => f.id === filter)!.label.toLowerCase()} orders`
                    )}
            </p>
            <p className="ink-soft mx-auto mt-1.5 max-w-md text-[16px] font-medium leading-relaxed">
              {filter === "all"
                ? t(
                    "Tagihan meja, pesanan yang disimpan, dan pesanan QR muncul di sini sampai dibayar.",
                    "Open table bills, held orders, and QR orders stay here until paid."
                  )
                : t("Ganti saringan untuk melihat pesanan lain.", "Switch filters to view other orders.")}
            </p>
          </div>
        ) : (
          <ul className="space-y-3">
            {shown.map((o) => (
              <li key={o.id}>
                <OrderCard order={o} active={selected === o.id} onOpen={() => setSelected(o.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {isWide ? (
        <aside className="till-side max-lg:!hidden">
          {current ? (
            <OrderDetail key={current.id} order={current} busy={busyId === current.id} actions={actions} onClose={() => setSelected(null)} printSlot={printSlot} />
          ) : (
            <div className="till-pad flex flex-1 flex-col items-center justify-center text-center">
              <p className="text-[20px] font-bold tracking-[-0.015em]">{t("Pilih pesanan", "Select an order")}</p>
              <p className="ink-soft mt-2 max-w-[20rem] text-[16px] font-medium leading-relaxed">
                {t("Rincian item, pengiriman ke dapur/bar, dan pembayaran muncul di sini.", "Items, send to bar/kitchen, and checkout appear here.")}
              </p>
              {open.length > 0 && (
                <div className="mt-8 tabular-nums">
                  <p className="ink-soft text-[15px] font-medium">
                    {isEn ? `${open.length} unpaid ${open.length === 1 ? "order" : "orders"} open` : `${open.length} pesanan belum dibayar`}
                  </p>
                  <p className="mt-1 text-[28px] font-bold leading-tight tracking-[-0.03em]">{formatRupiah(openSum)}</p>
                  {counts.send > 0 && (
                    <p className="mt-1 text-[15px] font-semibold text-[color:var(--warn)]">
                      {isEn ? `${counts.send} waiting to send` : `${counts.send} perlu dikirim ke dapur/bar`}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </aside>
      ) : current ? (
        <Arriving className="till-scrim lg:!hidden" onClick={() => setSelected(null)}>
          <div ref={drawerRef} role="dialog" aria-modal="true" aria-label={t("Rincian pesanan", "Order details")} className="till-drawer" onClick={(e) => e.stopPropagation()}>
            <OrderDetail key={current.id} order={current} busy={busyId === current.id} actions={actions} onClose={() => setSelected(null)} printSlot={printSlot} notice={notice} />
          </div>
        </Arriving>
      ) : null}
    </main>
  );
}

export function SyncStatus({ stale, error, onRetry }: { stale: boolean; error: string | null; onRetry: () => void }) {
  const { t } = useLang();
  if (!error && !stale) {
    return (
      <span className="ink-soft flex items-center gap-2 text-[15px] font-medium" role="status">
        <span className="h-2 w-2 rounded-full bg-[color:var(--good)]" /> {t("Tersambung", "Connected")}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-2 text-[15px] font-semibold text-[color:var(--warn)]" role="status">
      <span className="h-2 w-2 rounded-full bg-[color:var(--warn-mark)]" />
      {error ? t("Koneksi terputus · data mungkin tidak terbaru", "Connection lost · data may be outdated") : t("Memperbarui…", "Updating…")}
      {error && (
        <button type="button" onClick={onRetry} className="till-text !text-[color:var(--warn)] underline underline-offset-4">
          {t("Coba lagi", "Retry")}
        </button>
      )}
    </span>
  );
}

/** Where the order stands, in the app's status colours. */
function OrderState({ o }: { o: ActiveOrder }) {
  const { lang, t } = useLang();
  const items = o.lines.filter((l) => !l.sent_batch).reduce((n, l) => n + Number(l.quantity), 0);
  return (
    <>
      {needsSending(o) ? (
        <span className="till-pill" data-tone="warn">
          <IconClock className="h-4 w-4" />
          {t("Perlu dikirim", "To send")} · {items}
        </span>
      ) : isTableBill(o) ? (
        <span className="till-pill" data-tone="good">
          <IconCheck className="h-4 w-4" />
          {t("Dikirim ke dapur/bar", "Sent to bar/kitchen")}
          {o.sent_batches > 1 ? ` · ${o.sent_batches}×` : ""}
        </span>
      ) : (
        <span className="till-pill">{t("Disimpan", "Held")}</span>
      )}
      {o.price_changes.length > 0 && (
        <span className="till-pill" data-tone="warn">
          {t("Harga berubah", "Price changed")}
        </span>
      )}
      {o.previous_day && (
        <span className="till-pill">
          {serviceDateLabel(o.service_date, lang)}
        </span>
      )}
    </>
  );
}

/** Who it came from; a till bill a guest is adding to from the menu says both. */
const whoOf = (o: ActiveOrder, lang: "id" | "en") => {
  const guestAdds = o.source !== "menu" && o.lines.some((l) => l.from_guest && !l.sent_batch);
  return [`${sourceLabel(o.source, lang)}${guestAdds ? " + QR" : ""}`, o.guest_name].filter(Boolean).join(" · ");
};

function OrderCard({
  order: o,
  active,
  onOpen,
}: {
  order: ActiveOrder;
  active: boolean;
  onOpen: () => void;
}) {
  const { lang, t } = useLang();
  const waited = minutesSince(o.placed_at);
  const urgent = needsSending(o) && waited >= 10;
  const title = orderTitle(o, lang);
  // The same dish in two sizes is one picture with one count.
  const dishes = Array.from(
    o.lines
      .reduce((m, l) => {
        const seen = m.get(l.name);
        m.set(l.name, { name: l.name, itemId: l.item_id, qty: (seen?.qty ?? 0) + Number(l.quantity) });
        return m;
      }, new Map<string, { name: string; itemId: string | null; qty: number }>())
      .values()
  );
  const rest = dishes.length - 2;
  return (
    <button type="button" onClick={onOpen} aria-current={active} className="till-card flex min-h-[8.25rem] items-stretch gap-4 px-4 py-3.5 max-sm:flex-wrap max-sm:gap-y-3 min-[1200px]:gap-5 min-[1200px]:px-5">
      <span className="flex w-[11.5rem] shrink-0 flex-col items-start justify-between gap-1.5 max-sm:w-0 max-sm:flex-1 min-[1200px]:w-[14.5rem]">
        <span className="max-w-full">
          <span className={`block font-bold leading-tight tabular-nums tracking-[-0.025em] [overflow-wrap:anywhere] ${title.length > 13 ? "text-[19px] min-[1200px]:text-[21px]" : "text-[23px] min-[1200px]:text-[26px]"}`}>{title}</span>
          <span className="ink-soft mt-0.5 block truncate text-[15px] font-medium tabular-nums">
            {[o.order_type === "dine_in" && o.table_label ? o.order_no : null, o.external_ref, whoOf(o, lang)].filter(Boolean).join(" · ")}
          </span>
        </span>
        <span className="flex max-w-full flex-wrap gap-1.5">
          <OrderState o={o} />
        </span>
      </span>
      {/* A phone puts the dishes under the name and the price, across the card. */}
      <span className="flex min-w-0 flex-1 flex-col justify-between gap-1.5 max-sm:order-last max-sm:basis-full">
        <span className="flex items-center gap-4">
          {dishes.slice(0, 2).map((d) => (
            <span key={d.name} className="flex items-center gap-2">
              <PosPhoto name={d.name} size="sm" />
              <span className="text-[19px] font-bold tabular-nums">{d.qty}×</span>
            </span>
          ))}
        </span>
        <span className="ink-soft line-clamp-2 text-[14px] font-medium leading-snug">
          {serviceLabel(o.order_type, lang)} · {dishes.slice(0, 2).map((d) => d.name).join(", ")}
          {rest > 0 ? ` +${rest} ${t("lagi", "more")}` : ""}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end justify-between text-right">
        <span>
          <span className="block text-[21px] font-bold leading-tight tabular-nums tracking-[-0.025em] min-[1200px]:text-[23px]">{formatRupiah(o.total)}</span>
          <span className={`mt-1 block text-[14px] tabular-nums ${urgent ? "font-semibold" : "ink-soft font-medium"}`}>
            {clockTime(o.placed_at, lang)} · {waitLabel(waited, lang)}
          </span>
        </span>
        <span className="ink-soft text-[14px] font-semibold">{t("Belum dibayar", "Unpaid")}</span>
      </span>
    </button>
  );
}

function LineRow({ l, table }: { l: ActiveLine; table: boolean }) {
  const { t } = useLang();
  const qty = Number(l.quantity);
  const off = Number(l.line_discount ?? 0);
  return (
    <li className="flex items-start gap-3 border-b border-[color:var(--border)] py-3">
      <span className="w-7 shrink-0 text-[17px] font-semibold tabular-nums">{qty}×</span>
      <div className="min-w-0 flex-1">
        <p className="text-[17px] font-semibold leading-snug [overflow-wrap:anywhere]">
          {l.name}
          {l.size ? ` · ${l.size}` : ""}
          {l.from_guest && !l.sent_batch && <>{" "}<span className="pill-quiet align-middle">QR{l.guest_name ? ` · ${l.guest_name}` : ""}</span></>}
        </p>
        <p className="ink-soft text-[14px] font-medium leading-snug">
          {l.modifiers.length > 0 ? l.modifiers.join(", ") : qty > 1 && l.line_total ? `${formatRupiah(Number(l.line_total) / qty)} ${t("per item", "each")}` : ""}
        </p>
        {off > 0 && <p className="ink-soft text-[14px] font-medium leading-snug tabular-nums">{t("diskon", "discount")} {formatRupiah(off)}</p>}
        {l.notes && <p className="mt-0.5 text-[14px] font-semibold leading-snug [overflow-wrap:anywhere]">“{l.notes}”</p>}
        {table && l.sent_batch && (
          <p className="mt-1 flex items-center gap-1.5 text-[14px] font-semibold text-[color:var(--good)]">
            <IconCheck className="h-4 w-4 shrink-0" />
            {t("Sudah dikirim", "Sent")}
            {l.sent_batch > 1 && <span className="ink-soft font-medium">· {t(`Tambahan ${l.sent_batch - 1}`, `Add-on ${l.sent_batch - 1}`)}</span>}
          </p>
        )}
      </div>
      {l.line_total && <span className="shrink-0 text-[17px] font-semibold tabular-nums">{formatRupiah(Number(l.line_total) - off)}</span>}
    </li>
  );
}

/** What the server put on top of the items after everything that came off. */
const addedOnTop = (o: ActiveOrder) =>
  Number(o.total) - Number(o.subtotal ?? 0) + Number(o.discount_total ?? 0) + Number(o.promo_total ?? 0);

function OrderDetail({
  order: o,
  busy,
  actions,
  onClose,
  printSlot,
  notice,
}: {
  order: ActiveOrder;
  busy: boolean;
  actions: ActiveActions;
  onClose: () => void;
  printSlot?: (o: ActiveOrder) => ReactNode;
  notice?: ReactNode;
}) {
  const { lang, isEn, t } = useLang();
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");
  const [attemptedCancel, setAttemptedCancel] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  useEscape(cancelling && !busy, () => setCancelling(false));

  const head = orderHeading(o, lang);
  const title = orderTitle(o, lang);
  const unsent = o.lines.filter((l) => !l.sent_batch);
  const sent = o.lines.filter((l) => l.sent_batch).sort((a, b) => (a.sent_batch ?? 0) - (b.sent_batch ?? 0));
  const table = isTableBill(o);
  const reasonNeeded = o.sent_batches > 0;
  const unsentTotal = unsent.reduce((n, l) => n + Number(l.quantity), 0);
  const waited = minutesSince(o.placed_at);
  const cancelReasons = isEn ? CANCEL_REASONS_EN : CANCEL_REASONS_ID;
  const missingReason = reasonNeeded && !reason.trim();

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="till-pad flex flex-none items-start gap-3 pb-3 pt-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-[26px] font-bold leading-tight tabular-nums tracking-[-0.025em] [overflow-wrap:anywhere]">{title}</h2>
          <p className="ink-soft mt-0.5 truncate text-[15px] font-medium tabular-nums">{[head.sub, whoOf(o, lang)].filter(Boolean).join(" · ")}</p>
          <p className={`text-[15px] tabular-nums ${needsSending(o) && waited >= 10 ? "font-semibold" : "ink-soft font-medium"}`}>
            {serviceLabel(o.order_type, lang)} · {t("Dibuka", "Opened").toLowerCase()} {clockTime(o.placed_at, lang)} · {waitLabel(waited, lang)}
            {waited >= 1 ? t(" lalu", " ago") : ""}
          </p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            <OrderState o={o} />
          </div>
        </div>
        <button type="button" onClick={onClose} aria-label={t("Tutup rincian", "Close details")} className="till-round">
          <IconClose className="h-5 w-5" />
        </button>
      </header>

      <div className="till-scroll till-pad flex-1 pb-3">
        {o.price_changes.length > 0 && (
          <div className="till-notice mb-3" data-tone="warn" role="alert">
            <p className="flex items-center gap-2 text-[16px] font-bold">
              <IconAlert className="h-5 w-5" /> {t("Harga berubah sejak dipesan", "Prices changed since ordering")}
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
              <button type="button" onClick={() => actions.reprice(o)} disabled={busy} className="till-btn mt-3 w-full !bg-[color:var(--surface)]">
                {t("Perbarui ke harga sekarang", "Update to current prices")}
              </button>
            ) : (
              <button type="button" onClick={() => actions.resume(o)} disabled={busy} className="till-btn mt-3 w-full !bg-[color:var(--surface)]">
                {t("Ubah pesanan", "Edit order")}
              </button>
            )}
          </div>
        )}

        <FreeOutNote rows={o.payment === "unpaid" ? o.bonus_out : undefined} className="mb-3" />
        {table && unsent.length > 0 && <p className="pt-1 text-[15px] font-semibold">{t("Belum dikirim ke dapur/bar", "Waiting to send")}</p>}
        <ul>
          {unsent.map((l, i) => (
            <LineRow key={l.uid ?? `u${i}`} l={l} table={table} />
          ))}
          {sent.map((l, i) => (
            <LineRow key={l.uid ?? `s${i}`} l={l} table={table} />
          ))}
          {(o.bonus ?? []).map((b, i) => (
            <li key={`b${i}`} className="flex items-start gap-3 border-b border-[color:var(--border)] py-3">
              <span className="w-7 shrink-0 text-[17px] font-semibold tabular-nums">{Number(b.quantity)}×</span>
              <div className="min-w-0 flex-1">
                <p className="text-[17px] font-semibold leading-snug">
                  {b.name}
                  {b.size ? ` · ${b.size}` : ""}
                </p>
                <p className="text-[14px] font-medium leading-snug text-[color:var(--good)]">{t("Gratis", "Free")} · {b.promo_name}</p>
              </div>
              <span className="shrink-0 text-[17px] font-semibold tabular-nums">{formatRupiah(Number(b.unit_price) * Number(b.quantity))}</span>
            </li>
          ))}
        </ul>
        {o.cancelled_lines.length > 0 && (
          <div className="mt-4">
            <p className="text-[15px] font-semibold">{t("Dibatalkan", "Cancelled")}</p>
            <ul className="mt-1 space-y-1">
              {o.cancelled_lines.map((c, i) => (
                <li key={i} className="ink-soft text-[14px] font-medium">
                  <span className="line-through decoration-1">
                    {Number(c.quantity)}× {c.name}
                    {c.size ? ` · ${c.size}` : ""}
                  </span>{" "}
                  · {c.reason} · {clockTime(c.at, lang)}
                </li>
              ))}
            </ul>
          </div>
        )}
        {o.note && (
          <p className="mt-3 text-[15px] font-medium">
            {t("Catatan:", "Note:")} {o.note}
          </p>
        )}
        {printSlot && o.print_jobs.length > 0 && printSlot(o)}
      </div>

      <footer className="till-pad flex-none pb-2.5">
        {notice && <div className="pb-2.5">{notice}</div>}
        <div className="till-line pt-3" />
        <div className="flex items-center gap-2 pb-2.5">
          <button type="button" onClick={() => actions.resume(o)} disabled={busy} className="till-btn min-w-0 flex-1">
            {t("Tambah / ubah", "Add / edit")}
          </button>
          <button
            type="button"
            onClick={() => {
              setCancelError(null);
              setAttemptedCancel(false);
              setCancelling(true);
            }}
            disabled={busy}
            data-tone="bad"
            className="till-text !min-h-[3rem] !px-5"
          >
            {t("Batalkan", "Cancel")}
          </button>
        </div>
        {Number(o.discount_total ?? 0) + Number(o.promo_total ?? 0) > 0 && (
          <dl className="mb-1.5 space-y-0.5">
            <Figure label="Subtotal" value={formatRupiah(o.subtotal ?? 0)} />
            {Number(o.discount_total) > 0 && <Figure label={t("Diskon", "Discount")} value={`−${formatRupiah(o.discount_total!)}`} tone="good" />}
            {Number(o.promo_total) > 0 && <Figure label="Promo" value={`−${formatRupiah(o.promo_total!)}`} tone="good" />}
            {addedOnTop(o) > 0 && <Figure label={t("Pajak & biaya", "Tax & fees")} value={formatRupiah(addedOnTop(o))} />}
          </dl>
        )}
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[17px] font-bold">{table ? t("Total sementara", "Estimated bill") : t("Total sementara", "Estimated total")}</span>
          <span className="text-[30px] font-bold leading-[1.2] tabular-nums tracking-[-0.03em] min-[1200px]:text-[32px]">{formatRupiah(o.total)}</span>
        </div>
        <div className="mt-2.5 flex gap-2.5">
          {needsSending(o) ? (
            <>
              <button type="button" onClick={() => actions.pay(o)} disabled={busy || o.price_changes.length > 0} className="till-btn till-btn-lg shrink-0">
                {t("Bayar", "Pay")}
              </button>
              <button type="button" onClick={() => void actions.send(o)} disabled={busy} className="till-btn till-btn-lg min-w-0 flex-1 !px-3" data-tone="primary">
                {t("Kirim ke dapur/bar", "Send to bar/kitchen")} · {unsentTotal}
              </button>
            </>
          ) : (
            <button type="button" onClick={() => actions.pay(o)} disabled={busy || o.price_changes.length > 0} className="till-btn till-btn-lg flex-1" data-tone="primary">
              {t("Bayar", "Pay")} {formatRupiah(o.total)}
            </button>
          )}
        </div>
        <Hint missing={null}>{t("Belum dibayar · dihitung ulang saat bayar", "Unpaid · recalculated at checkout")}</Hint>
      </footer>

      {cancelling && (
        <Sheet
          z={60}
          title={t(`Batalkan ${title}?`, `Cancel ${title}?`)}
          sub={t("Belum dibayar", "Unpaid")}
          onClose={() => !busy && setCancelling(false)}
          footer={
            <>
              <div className="flex gap-3">
                <button type="button" disabled={busy} onClick={() => setCancelling(false)} className="till-btn till-btn-lg min-w-[7.5rem]">
                  {t("Kembali", "Back")}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (missingReason) {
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
                  aria-disabled={missingReason || undefined}
                  className="till-btn till-btn-lg flex-1"
                  data-tone="danger"
                >
                  {t("Batalkan pesanan", "Cancel order")}
                </button>
              </div>
              <Hint
                missing={missingReason ? t("Tulis alasannya — bar/dapur membacanya di slip BATAL", "Enter a reason — bar/kitchen sees it on the VOID slip") : null}
                blocked={attemptedCancel}
              />
            </>
          }
        >
          <SheetBody>
            <label className="mb-2 block text-[16px] font-semibold" htmlFor={`cancel-${o.id}`}>
              {t("Alasan batal", "Cancellation reason")}
              {reasonNeeded ? "" : <span className="ink-soft font-medium">{t(" (opsional)", " (optional)")}</span>}
            </label>
            <input
              ref={reasonRef}
              id={`cancel-${o.id}`}
              autoFocus
              value={reason}
              onChange={(e) => {
                setReason(e.target.value.slice(0, 200));
                setAttemptedCancel(false);
              }}
              className="till-field !h-14"
              placeholder={t("mis. tamu tidak jadi", "e.g. guest cancelled")}
              aria-required={reasonNeeded}
              aria-invalid={(attemptedCancel && missingReason) || undefined}
            />
            <div className="mt-3 flex flex-wrap gap-2">
              {cancelReasons.map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={reason === r}
                  onClick={() => {
                    setReason(r);
                    setAttemptedCancel(false);
                  }}
                  className="till-btn"
                >
                  {r}
                </button>
              ))}
            </div>
            <p className="ink-soft mt-5 text-[16px] font-medium leading-relaxed">
              {reasonNeeded
                ? t(
                    "Sebagian sudah dikirim: bar/dapur mendapat slip BATAL dengan alasan ini. Belum dibayar, jadi tidak ada uang yang dikembalikan.",
                    "Some items were already sent: bar/kitchen gets a VOID slip with this reason. Unpaid, so no cash is refunded."
                  )
                : t("Belum dibayar, jadi tidak ada stok atau uang yang dikembalikan.", "Unpaid, so no stock or cash is refunded.")}
            </p>
            {cancelError && (
              <p role="alert" className="till-notice mt-4" data-tone="bad">
                {cancelError}
              </p>
            )}
          </SheetBody>
        </Sheet>
      )}
    </div>
  );
}
