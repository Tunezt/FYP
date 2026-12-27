"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconAlert, IconChevronDown } from "@/components/icons";
import { tableName } from "@/components/pos/parts";
import { formatQty } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import type { KitchenTicket } from "@/lib/pos";
import { IconStop } from "./KitchenIcons";
import { kitchenHeading, tableOf } from "./TicketCard";
import styles from "./kitchen.module.css";

const time = (iso: string | null) => (iso ? new Date(iso).getTime() : 0);

/** "2× Americano Large", each dish whole on its line, never cut or counted away. */
function Dishes({ lines }: { lines: KitchenTicket["lines"] }) {
  return (
    <>
      {lines.map((l, i) => (
        <span key={i}>
          <span className="inline-block">
            {formatQty(l.quantity)}× {l.size ? `${l.item_name} ${l.size}` : l.item_name || l.name}
            {i < lines.length - 1 ? "," : ""}
          </span>{" "}
        </span>
      ))}
    </>
  );
}

/** Orders taken back after the kitchen had them. The newest are said in full;
 *  older ones share one box, a line each, with every dish that must not be made:
 *  one nobody sees is one somebody cooks. The room they need comes from tighter
 *  lines, and the queue keeps its own under them. None of them leaves the screen
 *  before "Oke, mengerti". */
export function CancelBanners({
  cancellations,
  tickets,
  notices,
  busy,
  onAck,
}: {
  cancellations: KitchenTicket[];
  tickets: KitchenTicket[];
  notices: Record<string, string>;
  busy: Record<string, boolean>;
  onAck: (tk: KitchenTicket) => void;
}) {
  const { lang, t } = useLang();
  const [wide, setWide] = useState(false);
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const movedAt = useRef(0);
  const known = useRef<Set<string> | null>(null);

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1280px)");
    const sync = () => setWide(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const sorted = useMemo(() => [...cancellations].sort((a, b) => time(b.reversed_at) - time(a.reversed_at)), [cancellations]);
  const full = wide ? 2 : 1;
  const folded = sorted.slice(full);
  const shown = open ? sorted : sorted.slice(0, full);
  const shownKey = shown.map((tk) => tk.order_id).join();

  // Each time the row under the finger changes, a tap meant for the last one
  // must not close the one that took its place.
  useEffect(() => {
    movedAt.current = Date.now();
  }, [shownKey]);

  // A new one is always seen: the list goes back to its top.
  const allKey = sorted.map((tk) => tk.order_id).join();
  useEffect(() => {
    const ids = new Set(allKey.split(","));
    const added = known.current !== null && [...ids].some((id) => !known.current!.has(id));
    known.current = ids;
    if (added) listRef.current?.scrollTo({ top: 0 });
  }, [allKey]);

  // Which edge has more behind it. Measured rather than left to a scroll
  // timeline: that one keeps its last fade when the list shrinks to fit.
  const [more, setMore] = useState({ above: false, below: false });
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const look = () => {
      const above = list.scrollTop > 1;
      const below = list.scrollHeight - list.clientHeight - list.scrollTop > 1;
      setMore((m) => (m.above === above && m.below === below ? m : { above, below }));
    };
    look();
    const watch = new ResizeObserver(look);
    watch.observe(list);
    for (const row of list.children) watch.observe(row);
    list.addEventListener("scroll", look, { passive: true });
    return () => {
      watch.disconnect();
      list.removeEventListener("scroll", look);
    };
  }, [shownKey, open]);

  const nameOf = (tk: KitchenTicket) => {
    const table = tableOf(tk);
    return table ? `${tableName(table, lang)} (${tk.order_no})` : tk.order_no;
  };

  return (
    <section aria-label={t("Pesanan dibatalkan", "Cancelled orders")} className={styles.cancelArea} data-open={(open && folded.length > 0) || undefined}>
      <div ref={listRef} className={styles.cancelList} data-above={more.above || undefined} data-below={more.below || undefined}>
        {shown.map((tk) => (
          <Banner
            key={tk.order_id}
            ticket={tk}
            tickets={tickets}
            short={open && !wide}
            notice={notices[tk.order_id]}
            busy={!!busy[tk.order_id]}
            onAck={() => {
              if (Date.now() - movedAt.current > 450) onAck(tk);
            }}
          />
        ))}
        {!open && folded.length > 0 && (
          <button type="button" onClick={() => setOpen(true)} aria-expanded={false} className={styles.cancelFold}>
            <span className="shrink-0">{t("Batal juga:", "Also cancelled:")}</span>
            <span className="min-w-0 flex-1 text-left tabular-nums">
              {folded.map((tk) => (
                <span key={tk.order_id} className={styles.cancelFoldRow}>
                  <strong className="font-bold">{nameOf(tk)}</strong> · <Dishes lines={tk.lines} />
                </span>
              ))}
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {t("Buka", "Open")}
              <IconChevronDown className="h-5 w-5" />
            </span>
          </button>
        )}
      </div>
      {/* Only when even this does not fit: then it says so, and a tap goes there. */}
      {more.below && !open && (
        <button type="button" onClick={() => listRef.current?.scrollBy({ top: listRef.current.clientHeight * 0.8, behavior: "smooth" })} className={styles.cancelMore}>
          {t("Masih ada yang batal di bawah", "More cancelled below")}
          <IconChevronDown className="h-5 w-5" />
        </button>
      )}
      {open && folded.length > 0 && (
        <button type="button" onClick={() => setOpen(false)} aria-expanded className={`${styles.cancelFold} ${styles.cancelFoldOpen}`}>
          <strong className="min-w-0 flex-1 text-left font-bold tabular-nums">
            {t(`${sorted.length} pembatalan`, `${sorted.length} cancellations`)}
            {more.below ? t(", geser untuk lihat yang di bawah", ", scroll to see the rest") : ""}
          </strong>
          <span className="flex shrink-0 items-center gap-1.5">
            {t("Lipat", "Fold")}
            <IconChevronDown className="h-5 w-5 rotate-180" />
          </span>
        </button>
      )}
    </section>
  );
}

function Banner({
  ticket: tk,
  tickets,
  short,
  notice,
  busy,
  onAck,
}: {
  ticket: KitchenTicket;
  tickets: KitchenTicket[];
  /** All of them open on a small screen: the same sentence is not said five times,
   *  so the last one's dishes still fit. */
  short: boolean;
  notice: string | undefined;
  busy: boolean;
  onAck: () => void;
}) {
  const { lang, t } = useLang();
  const head = kitchenHeading(tk, lang);

  const table = tableOf(tk);
  const sameBill = tickets.some((o) => o.order_id !== tk.order_id && !!tk.bill_id && o.bill_id === tk.bill_id);
  const others = table
    ? tickets.filter((o) => o.order_id !== tk.order_id && (!tk.bill_id || o.bill_id !== tk.bill_id) && tableOf(o)?.toLowerCase() === table.toLowerCase())
    : [];
  const nos = [...new Set(others.map((o) => o.order_no))].join(", ");
  const carryOn = [
    sameBill ? t("Item lain di pesanan ini tetap dibuat.", "Everything else on this order carries on.") : "",
    others.length > 0 && table ? t(`Pesanan lain ${tableName(table, "id")} (${nos}) tetap berjalan.`, `Other ${tableName(table, "en")} orders (${nos}) carry on.`) : "",
  ]
    .filter(Boolean)
    .join(" ");
  const removed = short
    ? carryOn ? "" : t("Jangan dibuat.", "Do not make these.")
    : t("Sudah dihapus dari antrean — jangan buat item ini.", "Removed from the queue — do not make these items.");

  return (
    <div role="alert" className={styles.cancelBanner}>
      <span className={styles.cancelStopTag}>
        <IconStop className="h-6 w-6 shrink-0" />
        <span>{t("Hentikan", "Stop")}</span>
      </span>
      <div className="min-w-0 flex-1">
        <p className={styles.cancelItems}>
          <span className={`${styles.brandNum} ${styles.cancelTitle}`}>
            {head.main}
            {head.sub ? ` · ${head.sub}` : ""} {tk.status === "refunded" ? t("dikembalikan", "refunded") : tk.item_only ? t("batal item", "item voided") : t("dibatalkan", "voided")}
          </span>{" "}
          <Dishes lines={tk.lines} />
        </p>
        {/* A voided order never stays on the board, so say which cards are NOT affected:
            the cook must not throw away another order from the same table. */}
        <p className={styles.cancelScope}>
          {[removed, carryOn].filter(Boolean).join(" ")}
          {tk.reversed_by || tk.reversal_reason ? (
            <span className={styles.cancelMeta}>
              {[
                tk.reversed_by ? `${tk.item_only || tk.paid === false ? t("Oleh", "By") : t("Disetujui", "Approved by")} ${tk.reversed_by}` : null,
                tk.reversal_reason ? `${t("Alasan:", "Reason:")} ${tk.reversal_reason}` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          ) : null}
        </p>
        {notice ? (
          <p role="alert" className={styles.cancelNotice}>
            <IconAlert className="h-4 w-4 shrink-0" />
            <span>{notice}</span>
          </p>
        ) : null}
      </div>
      <button type="button" onClick={onAck} disabled={busy} className={styles.cancelAck}>
        {busy ? t("Menyimpan…", "Saving…") : t("Oke, mengerti", "Got it")}
      </button>
    </div>
  );
}
