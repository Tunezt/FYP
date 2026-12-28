"use client";

import { memo } from "react";
import { IconAlert, IconCheck, IconClock, IconNote } from "@/components/icons";
import { tableName } from "@/components/pos/parts";
import { formatQty } from "@/lib/format";
import { useLang, type Lang } from "@/lib/i18n";
import {
  clockTime,
  minutesSince,
  orderHeading,
  orderLabel,
  serviceLabel,
  waitLabel,
  type KitchenLine,
  type KitchenTicket,
  type PrepState,
} from "@/lib/pos";
import { bareTable } from "@/lib/table-name";
import { allDayKey } from "./AllDayRail";
import { IconBag, IconScooter, IconUtensils } from "./KitchenIcons";
import styles from "./kitchen.module.css";

/** A ticket with the ojol app's own order code, once it is known. */
export type CodedTicket = KitchenTicket & { external_ref?: string | null };

/** Dine-in table label without its "Meja"/"Table" prefix, or null. */
export function tableOf(tk: KitchenTicket): string | null {
  if (tk.order_type !== "dine_in") return null;
  return bareTable(tk.table_label) || null;
}

/** The heading of an order in the kitchen. The table is named by the till's own
 *  rule: "MEJA 17", "MEJA A1", but "TERAS 12". */
export function kitchenHeading(tk: KitchenTicket, lang: Lang): ReturnType<typeof orderHeading> {
  const head = orderHeading(tk, lang);
  const table = tableOf(tk);
  return table ? { ...head, main: tableName(table, lang).toUpperCase() } : head;
}

function ServiceIcon({ orderType }: { orderType: string }) {
  if (orderType === "dine_in") return <IconUtensils className="h-3.5 w-3.5 shrink-0" />;
  if (orderType === "takeaway") return <IconBag className="h-3.5 w-3.5 shrink-0" />;
  return <IconScooter className="h-3.5 w-3.5 shrink-0" />;
}

export function ServiceBadge({ orderType }: { orderType: string }) {
  const { lang } = useLang();
  const packOut = orderType !== "dine_in";
  return (
    <span className={`${styles.serviceBadge} ${packOut ? styles.serviceBadgePack : styles.serviceBadgeDine}`}>
      <ServiceIcon orderType={orderType} />
      <span>{serviceLabel(orderType, lang)}</span>
    </span>
  );
}

type CardProps = {
  ticket: CodedTicket;
  now: number;
  busy: boolean;
  /** Item ticks still being saved: more may be tapped, the card itself waits. */
  ticking?: boolean;
  notice?: string;
  isFresh?: boolean;
  focusItemKey?: string | null;
  onMove: (t: KitchenTicket, s: PrepState) => void;
  onToggle: (t: KitchenTicket, l: KitchenLine) => void;
};

/** The clock only counts for a card when it changes a minute written on it. */
function sameCard(a: CardProps, b: CardProps): boolean {
  const minutes = (p: CardProps) => `${minutesSince(p.ticket.sold_at, p.now)} ${p.ticket.state_since ? minutesSince(p.ticket.state_since, p.now) : ""}`;
  return (Object.keys({ ...a, ...b }) as (keyof CardProps)[]).every((k) => k === "now" || a[k] === b[k]) && minutes(a) === minutes(b);
}

/** With sixty tickets on the board a tap or a new order draws its own card again, not all of them. */
export const TicketCard = memo(function TicketCard({
  ticket: tk,
  now,
  busy,
  ticking = false,
  notice,
  isFresh = false,
  focusItemKey = null,
  onMove,
  onToggle,
}: CardProps) {
  const { lang, isEn, t } = useLang();
  const saving = busy || ticking;
  const waited = minutesSince(tk.sold_at, now);
  const isReady = tk.state === "ready";
  const level = isReady ? "ready" : waited >= 20 ? "long" : waited >= 10 ? "warm" : "fresh";
  const justIn = isFresh || (tk.state === "new" && waited < 2);

  const totalLines = tk.lines.length;
  const doneLines = tk.lines.filter((l) => l.done).length;
  const pending = totalLines - doneLines;
  const multi = totalLines > 1;
  const progressPct = totalLines > 0 ? Math.round((doneLines / totalLines) * 100) : 0;
  const head = kitchenHeading(tk, lang);

  // When a cook taps an item in the All-Day rail, highlight tickets still waiting on it.
  const hasFocusedPending =
    focusItemKey !== null &&
    !isReady &&
    tk.lines.some((l) => !l.done && allDayKey(l) === focusItemKey);
  const dimmedByFocus = focusItemKey !== null && !hasFocusedPending;

  const readyMinutes = tk.state_since ? minutesSince(tk.state_since, now) : null;
  const readyLevel = !isReady
    ? null
    : readyMinutes !== null && readyMinutes >= 10
      ? "long"
      : readyMinutes !== null && readyMinutes >= 5
        ? "warm"
        : "fresh";
  const ageText = isReady
    ? readyMinutes !== null && readyMinutes < 1
      ? t("Siap", "Ready")
      : readyMinutes !== null && readyMinutes < 60
      ? `${t("Siap", "Ready")} ${waitLabel(readyMinutes, lang)}`
      : `${t("Siap", "Ready")}${tk.state_since ? ` ${clockTime(tk.state_since, lang)}` : ""}`
    : justIn && waited < 1
      ? t("Baru masuk", "Just in")
      : waitLabel(waited, lang);

  // The top edge carries the lane's colour, so every card in a lane matches;
  // age lives in the time pill. A ready order left waiting escalates.
  const edgeClass = isReady
    ? readyLevel === "long"
      ? styles.edgeLong
      : readyLevel === "warm"
        ? styles.edgeWarm
        : styles.edgeReady
    : tk.state === "new"
      ? styles.edgeNew
      : styles.edgePrep;

  const ageClass = isReady
    ? readyLevel === "long"
      ? styles.ageLong
      : readyLevel === "warm"
        ? styles.ageWarm
        : styles.ageReady
    : level === "long"
      ? styles.ageLong
      : level === "warm"
        ? styles.ageWarm
        : justIn
          ? styles.ageJustIn
          : styles.ageFresh;

  const hasExtras = tk.batch_no > 0 || tk.source === "menu" || Boolean(tk.guest_name);
  const isTableMain =
    tk.order_type === "dine_in" &&
    Boolean(bareTable(tk.table_label));

  return (
    <article
      className={`${styles.ticket} ${
        justIn && !dimmedByFocus ? styles.ticketJustIn : ""
      } ${hasFocusedPending ? styles.ticketFocused : ""} ${dimmedByFocus ? styles.ticketDimmed : ""} ${edgeClass}`}
      aria-label={orderLabel(tk, lang)}
      data-order={tk.order_id}
    >
      <div className={styles.ticketHead}>
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          {/* A long table name takes a second line instead of being cut. */}
          <p
            className={`${styles.brandNum} min-w-0 font-bold tracking-[-0.02em] [overflow-wrap:anywhere] ${
              head.main.length > 12 ? "text-[1.375rem] leading-[1.15]" : "text-[1.5rem] leading-[1.06] xl:text-[1.8125rem] 2xl:text-[1.9375rem]"
            }`}
          >
            {head.main}
          </p>
          <span className={`${styles.ageBadge} ${ageClass} tabular-nums`}>
            {isReady && readyLevel === "fresh" ? (
              <IconCheck className="h-3.5 w-3.5 shrink-0" />
            ) : readyLevel === "warm" || readyLevel === "long" || level === "warm" || level === "long" ? (
              <IconClock className="h-3.5 w-3.5 shrink-0" />
            ) : null}
            <span>{ageText}</span>
          </span>
        </div>

        <div className={`mt-1 flex items-center justify-between gap-x-2 gap-y-1 ${tk.paid === false ? "flex-wrap" : "flex-nowrap"}`}>
          <div className="flex min-w-0 items-center gap-1.5">
            {isTableMain && !hasExtras ? (
              <>
                <ServiceBadge orderType={tk.order_type} />
                <span className={`${styles.cardMeta} truncate whitespace-nowrap`}>
                  {!isEn && head.sub ? head.sub.replace(/^Pesanan\s+/, "No. ") : head.sub}
                </span>
              </>
            ) : isTableMain ? (
              <span className={`${styles.cardMeta} min-w-0 [overflow-wrap:anywhere]`}>
                {t(`Pesanan ${tk.order_no}`, `Order ${tk.order_no}`)}
                {tk.guest_name ? ` · ${tk.guest_name}` : ""}
              </span>
            ) : (
              <>
                <ServiceBadge orderType={tk.order_type} />
                {tk.external_ref ? (
                  <span className={`${styles.brandNum} min-w-0 text-[1.0625rem] font-bold leading-tight [overflow-wrap:anywhere]`} title={t("Kode pesanan ojol", "Delivery app order code")}>
                    {tk.external_ref}
                  </span>
                ) : null}
              </>
            )}
          </div>
          <span className={`${styles.cardMeta} flex shrink-0 items-center gap-1.5 whitespace-nowrap`}>
            {tk.paid === false ? <span className={styles.sourceTag}>{t("Belum dibayar", "Unpaid")}</span> : null}
            <span>
              {t("masuk", "in")} {clockTime(tk.sold_at, lang)}
            </span>
          </span>
        </div>

        {hasExtras ? (
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {isTableMain ? <ServiceBadge orderType={tk.order_type} /> : null}
            {tk.batch_no > 0 ? (
              <span className={styles.addonTag}>
                {t(`Tambahan ${tk.batch_no}`, `Add-on ${tk.batch_no}`)}
              </span>
            ) : null}
            {tk.source === "menu" ? <span className={styles.sourceTag}>QR</span> : null}
            {!isTableMain && tk.guest_name ? (
              <span className={`${styles.cardMeta} min-w-0 [overflow-wrap:anywhere]`}>
                {tk.guest_name}
              </span>
            ) : null}
          </div>
        ) : null}

        {tk.delivery_address ? (
          <p className={`${styles.cardMeta} mt-1 line-clamp-2 leading-snug`}>{tk.delivery_address}</p>
        ) : null}
      </div>

      <ul className="hairline-t">
        {tk.lines.map((l, i) => {
          const qtyNum = Number(l.quantity);
          const isMultiQty = Number.isFinite(qtyNum) && qtyNum > 1;
          const tickable = !isReady && Boolean(l.line_id) && multi;
          const isDone = l.done && !isReady;
          const isMatch = hasFocusedPending && !l.done && allDayKey(l) === focusItemKey;
          const isSimple = l.modifiers.length === 0 && !l.notes;

          const body = (
            <>
              <span
                className={`${styles.qtyTile} tabular-nums ${
                  isDone ? styles.qtyTileDone : isMultiQty ? styles.qtyTileMulti : ""
                }`}
              >
                {formatQty(l.quantity, lang)}×
              </span>

              <span className={`min-w-0 flex-1 ${isDone ? styles.lineTextDone : ""}`}>
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[18.5px] font-semibold leading-[1.2] tracking-[-0.012em] xl:text-[19.5px] 2xl:text-[20.5px]">
                  <span className={`min-w-0 [overflow-wrap:anywhere] ${isDone ? "line-through decoration-2" : ""}`}>
                    {l.item_name || l.name}
                  </span>
                  {l.size ? (
                    <span className={`${styles.sizeTag} ${styles.sizeTagInline} ${isDone ? styles.sizeTagDone : ""}`}>
                      {l.size}
                    </span>
                  ) : null}
                </span>

                {l.modifiers.length > 0 ? (
                  <span className={styles.itemModifiers}>
                    {l.modifiers.join(" · ")}
                  </span>
                ) : null}

                {l.notes ? (
                  <span className={`${styles.itemNote} ${isDone ? styles.itemNoteDone : ""}`}>
                    <IconNote className="mt-[3px] h-4 w-4 shrink-0" />
                    <span>{l.notes}</span>
                  </span>
                ) : null}
              </span>

              {multi && !isReady ? (
                <span
                  aria-hidden
                  className={`${styles.checkBox} ${
                    l.done
                      ? styles.checkBoxDone
                      : tk.state === "preparing"
                        ? styles.checkBoxActive
                        : styles.checkBoxQuiet
                  }`}
                >
                  {l.done ? <IconCheck className="h-[18px] w-[18px]" /> : null}
                </span>
              ) : null}
            </>
          );

          return (
            <li
              key={l.line_id ?? i}
              className={`${i > 0 ? "hairline-t" : ""} ${isDone ? styles.lineRowDone : ""} ${
                isMatch ? styles.lineRowMatch : ""
              }`}
            >
              {tickable ? (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={l.done}
                  disabled={busy}
                  onClick={() => onToggle(tk, l)}
                  className={`${styles.lineBtn} ${isSimple ? styles.lineCentered : ""}`}
                >
                  {body}
                </button>
              ) : (
                <div className={`${styles.lineStatic} ${isSimple ? styles.lineCentered : ""}`}>{body}</div>
              )}
            </li>
          );
        })}
      </ul>

      {tk.note ? (
        <p className={styles.orderNote}>
          <IconNote className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong className="font-bold">{t("Catatan:", "Note:")}</strong> {tk.note}
          </span>
        </p>
      ) : null}

      <div className={`${styles.ticketFoot} hairline-t`}>
        {notice ? (
          <p role="alert" className={styles.cardNotice}>
            <IconAlert className="mt-0.5 h-[18px] w-[18px] shrink-0" />
            <span>{notice}</span>
          </p>
        ) : null}

        {tk.state === "new" ? (
          <button
            type="button"
            onClick={() => onMove(tk, "preparing")}
            disabled={saving}
            className={styles.ctaPrimary}
          >
            {saving ? t("Menyimpan…", "Saving…") : t("Mulai siapkan", "Start preparing")}
          </button>
        ) : null}

        {tk.state === "preparing" ? (
          multi && pending > 0 ? (
            <>
              <button
                type="button"
                onClick={() => onMove(tk, "ready")}
                disabled
                className={styles.ctaProgress}
              >
                <span className={styles.ctaProgressFill} style={{ width: `${progressPct}%` }} aria-hidden />
                <span className={styles.ctaProgressInner}>
                  <span>
                    {busy
                      ? t("Menyimpan…", "Saving…")
                      : isEn
                        ? `${pending} ${pending === 1 ? "item" : "items"} remaining`
                        : `${pending} item belum selesai`}
                  </span>
                  <span className={`${styles.ctaProgressRatio} tabular-nums`}>
                    {doneLines}/{totalLines}
                  </span>
                </span>
              </button>
              <p className={`${styles.cardMeta} mt-1 text-center`}>
                {t("Ketuk item yang sudah jadi", "Tap finished items")}
              </p>
            </>
          ) : (
            <button
              type="button"
              onClick={() => onMove(tk, "ready")}
              disabled={saving}
              className={styles.ctaPrimary}
            >
              {saving ? (
                t("Menyimpan…", "Saving…")
              ) : (
                <>
                  <IconCheck className="h-5 w-5 shrink-0" />
                  <span>{t("Siap diambil", "Ready for pickup")}</span>
                </>
              )}
            </button>
          )
        ) : null}

        {isReady ? (
          <>
            <button
              type="button"
              onClick={() => onMove(tk, "done")}
              disabled={busy}
              className={styles.ctaReady}
            >
              {busy ? (
                t("Menyimpan…", "Saving…")
              ) : (
                <>
                  <IconCheck className="h-5 w-5 shrink-0" />
                  <span>{t("Sudah diserahkan", "Handed over")}</span>
                </>
              )}
            </button>
            <p className={`${styles.cardMeta} mt-1.5 text-center`}>
              {/* Each part stays whole, so a narrow lane breaks between parts, never inside one. */}
              {[
                `${t("Siap sejak", "Ready since")} ${tk.state_since ? clockTime(tk.state_since, lang) : t("tadi", "earlier")}`,
                tk.state_by,
                waited >= 1 ? `${t("total", "total")} ${waitLabel(waited, lang)}` : null,
              ]
                .filter(Boolean)
                .map((part, i) => (
                  <span key={i} className="whitespace-nowrap">
                    {i > 0 ? " · " : ""}
                    {part}
                  </span>
                ))}
            </p>
          </>
        ) : null}
      </div>
    </article>
  );
});
