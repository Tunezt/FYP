"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconAlert, IconChevronDown } from "@/components/icons";
import { tableName } from "@/components/pos/parts";
import { formatQty } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { orderHeading, type KitchenTicket } from "@/lib/pos";
import { IconStop } from "./KitchenIcons";
import styles from "./kitchen.module.css";

/** Dine-in table label without its "Meja"/"Table" prefix, or null. */
function tableOf(tk: KitchenTicket): string | null {
  if (tk.order_type !== "dine_in") return null;
  return (tk.table_label ?? "").trim().replace(/^(meja|table)\s*/i, "") || null;
}

const time = (iso: string | null) => (iso ? new Date(iso).getTime() : 0);

/** Orders taken back after the kitchen had them. The newest are always said in
 *  full; older ones fold into one row that still names every order, because a
 *  number nobody sees is a dish somebody cooks. None of them leaves the screen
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
        {shown.map((tk, i) => (
          <Banner
            key={tk.order_id}
            ticket={tk}
            tickets={tickets}
            notice={notices[tk.order_id]}
            busy={!!busy[tk.order_id]}
            lines={i === 0 && !open ? 2 : 1}
            onAck={() => {
              if (Date.now() - movedAt.current > 450) onAck(tk);
            }}
          />
        ))}
      </div>
      {folded.length > 0 && (
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className={styles.cancelFold}>
          <span className="min-w-0 flex-1 text-left">
            {open ? (
              <strong className="font-bold tabular-nums">{t(`${sorted.length} pembatalan`, `${sorted.length} cancellations`)}</strong>
            ) : (
              <>
                <span className="font-medium">{t("Batal juga:", "Also cancelled:")}</span> <strong className="font-bold tabular-nums">{folded.map(nameOf).join(", ")}</strong>
              </>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {open ? t("Lipat", "Fold") : t("Buka", "Open")}
            <IconChevronDown className={`h-5 w-5 ${open ? "rotate-180" : ""}`} />
          </span>
        </button>
      )}
    </section>
  );
}

function Banner({
  ticket: tk,
  tickets,
  notice,
  busy,
  lines,
  onAck,
}: {
  ticket: KitchenTicket;
  tickets: KitchenTicket[];
  notice: string | undefined;
  busy: boolean;
  /** How many lines of dishes show before the rest waits behind a tap. */
  lines: 1 | 2;
  onAck: () => void;
}) {
  const { lang, t } = useLang();
  const head = orderHeading(tk, lang);
  const boxRef = useRef<HTMLParagraphElement>(null);
  const [all, setAll] = useState(false);
  const [hidden, setHidden] = useState(0);
  const portions = tk.lines.map((l) => Number(l.quantity) || 0);
  const portionKey = JSON.stringify(portions);

  // Dishes wrap whole, so the ones past the last line can be counted.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || all) return;
    const count = () => {
      const limit = box.getBoundingClientRect().bottom;
      const qty = JSON.parse(portionKey) as number[];
      let n = 0;
      box.querySelectorAll<HTMLElement>("[data-dish]").forEach((el, i) => {
        if (el.getBoundingClientRect().bottom > limit + 2) n += qty[i] ?? 0;
      });
      setHidden(Math.round(n * 1000) / 1000);
    };
    count();
    const watch = new ResizeObserver(count);
    watch.observe(box);
    return () => watch.disconnect();
  }, [all, portionKey, lines]);

  const table = tableOf(tk);
  const others = table ? tickets.filter((o) => o.order_id !== tk.order_id && tableOf(o)?.toLowerCase() === table.toLowerCase()) : [];
  const nos = others.map((o) => o.order_no).join(", ");
  const removed = t("Sudah dihapus dari antrean — jangan buat item ini.", "Removed from the queue — do not make these items.");

  return (
    <div role="alert" className={styles.cancelBanner}>
      <span className={styles.cancelStopTag}>
        <IconStop className="h-6 w-6 shrink-0" />
        <span>{t("Hentikan", "Stop")}</span>
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-end gap-3">
          <p ref={boxRef} className={styles.cancelItems} data-lines={all ? undefined : lines}>
            <span className={`${styles.brandNum} ${styles.cancelTitle}`}>
              {head.main}
              {head.sub ? ` · ${head.sub}` : ""} {tk.status === "refunded" ? t("dikembalikan", "refunded") : t("dibatalkan", "voided")}
            </span>{" "}
            {tk.lines.map((l, i) => (
              <span key={i}>
                <span data-dish className="inline-block">
                  {formatQty(l.quantity)}× {l.size ? `${l.item_name} ${l.size}` : l.item_name || l.name}
                  {i < tk.lines.length - 1 ? "," : ""}
                </span>{" "}
              </span>
            ))}
          </p>
          {(all || hidden > 0) && (
            <button type="button" onClick={() => setAll((v) => !v)} aria-expanded={all} className={styles.cancelMore}>
              {all ? t("Ringkas", "Less") : t(`+${formatQty(hidden, lang)} item`, `+${formatQty(hidden, lang)} ${hidden === 1 ? "item" : "items"}`)}
            </button>
          )}
        </div>
        {/* A voided order never stays on the board, so say which cards are NOT affected:
            the cook must not throw away another order from the same table. */}
        <p className={styles.cancelScope}>
          {others.length === 0 || !table
            ? removed
            : `${removed} ${t(`Pesanan lain ${tableName(table, "id")} (${nos}) tetap berjalan.`, `Other ${tableName(table, "en")} orders (${nos}) carry on.`)}`}
          {tk.reversed_by || tk.reversal_reason ? (
            <span className={styles.cancelMeta}>
              {[
                tk.reversed_by ? `${t("Disetujui", "Approved by")} ${tk.reversed_by}` : null,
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
