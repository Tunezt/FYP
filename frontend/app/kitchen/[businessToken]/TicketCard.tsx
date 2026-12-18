"use client";

import { IconCheck, IconClock, IconNote } from "@/components/icons";
import { formatQty } from "@/lib/format";
import { useLang } from "@/lib/i18n";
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
import { allDayKey } from "./AllDayRail";
import { IconBag, IconScooter, IconUtensils } from "./KitchenIcons";
import styles from "./kitchen.module.css";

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

export function TicketCard({
  ticket: tk,
  now,
  busy,
  notice,
  isFresh = false,
  focusItemKey = null,
  onMove,
  onToggle,
}: {
  ticket: KitchenTicket;
  now: number;
  busy: boolean;
  notice?: string;
  isFresh?: boolean;
  focusItemKey?: string | null;
  onMove: (t: KitchenTicket, s: PrepState) => void;
  onToggle: (t: KitchenTicket, l: KitchenLine) => void;
}) {
  const { lang, isEn, t } = useLang();
  const waited = minutesSince(tk.sold_at, now);
  const isReady = tk.state === "ready";
  const level = isReady ? "ready" : waited >= 20 ? "long" : waited >= 10 ? "warm" : "fresh";
  const justIn = isFresh || (tk.state === "new" && waited < 2);

  const totalLines = tk.lines.length;
  const doneLines = tk.lines.filter((l) => l.done).length;
  const pending = totalLines - doneLines;
  const multi = totalLines > 1;
  const progressPct = totalLines > 0 ? Math.round((doneLines / totalLines) * 100) : 0;
  const head = orderHeading(tk, lang);

  // When a cook taps an item in the All-Day rail, highlight tickets still waiting on it.
  const hasFocusedPending =
    focusItemKey !== null &&
    !isReady &&
    tk.lines.some((l) => !l.done && allDayKey(l) === focusItemKey);
  const dimmedByFocus = focusItemKey !== null && !hasFocusedPending;

  const readyMinutes = tk.state_since ? minutesSince(tk.state_since, now) : null;
  const ageText = isReady
    ? readyMinutes !== null && readyMinutes < 60
      ? `${t("Siap", "Ready")} ${waitLabel(readyMinutes, lang)}`
      : `${t("Siap", "Ready")}${tk.state_since ? ` ${clockTime(tk.state_since, lang)}` : ""}`
    : waitLabel(waited, lang);

  const stripClass =
    level === "ready"
      ? styles.stripReady
      : level === "long"
        ? styles.stripLong
        : level === "warm"
          ? styles.stripWarm
          : tk.state === "new"
            ? styles.stripNew
            : styles.stripFresh;

  const ageClass =
    level === "ready"
      ? styles.ageReady
      : level === "long"
        ? styles.ageLong
        : level === "warm"
          ? styles.ageWarm
          : styles.ageFresh;

  return (
    <article
      className={`${styles.ticket} ${level === "long" ? styles.ticketLong : ""} ${
        justIn && !dimmedByFocus ? styles.ticketJustIn : ""
      } ${hasFocusedPending ? styles.ticketFocused : ""} ${dimmedByFocus ? styles.ticketDimmed : ""}`}
      aria-label={orderLabel(tk, lang)}
    >
      <div className={`${styles.ticketStrip} ${stripClass}`} aria-hidden />

      <div className={styles.ticketHead}>
        <div className="flex items-start justify-between gap-2">
          <p className="min-w-0 truncate text-[1.5625rem] font-bold leading-[1.06] tracking-[-0.025em] tabular-nums xl:text-[1.8125rem] 2xl:text-[1.9375rem]">
            {head.main}
          </p>
          <span className={`${styles.ageBadge} ${ageClass} tabular-nums`}>
            {isReady ? (
              <IconCheck className="h-3.5 w-3.5 shrink-0" />
            ) : level === "warm" || level === "long" ? (
              <IconClock className="h-3.5 w-3.5 shrink-0" />
            ) : null}
            <span>{ageText}</span>
          </span>
        </div>

        <div className="mt-1.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {head.sub ? (
              <span className="truncate text-[13.5px] font-semibold text-[color:var(--ink-soft)] tabular-nums xl:text-[14.5px]">
                {head.sub}
              </span>
            ) : (
              <ServiceBadge orderType={tk.order_type} />
            )}
            {justIn && !head.sub ? (
              <span className={styles.justInTag}>{t("Baru masuk", "Just in")}</span>
            ) : null}
          </div>
          <span className="shrink-0 text-[12.5px] font-medium text-[color:var(--ink-faint)] tabular-nums">
            {t("bayar", "paid")} {clockTime(tk.sold_at, lang)}
          </span>
        </div>

        {head.sub ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <ServiceBadge orderType={tk.order_type} />
            {justIn ? <span className={styles.justInTag}>{t("Baru masuk", "Just in")}</span> : null}
            {tk.batch_no > 0 ? <span className={styles.addonTag}>{t("Tambahan", "Add-on")}</span> : null}
            {tk.source === "menu" ? <span className={styles.sourceTag}>QR</span> : null}
            {tk.guest_name ? (
              <span className="min-w-0 truncate text-[13.5px] font-medium text-[color:var(--ink-soft)]">
                {tk.guest_name}
              </span>
            ) : null}
          </div>
        ) : tk.batch_no > 0 || tk.source === "menu" || tk.guest_name ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {tk.batch_no > 0 ? <span className={styles.addonTag}>{t("Tambahan", "Add-on")}</span> : null}
            {tk.source === "menu" ? <span className={styles.sourceTag}>QR</span> : null}
            {tk.guest_name ? (
              <span className="min-w-0 truncate text-[13.5px] font-medium text-[color:var(--ink-soft)]">
                {tk.guest_name}
              </span>
            ) : null}
          </div>
        ) : null}

        {tk.delivery_address ? (
          <p className="ink-soft mt-1.5 line-clamp-2 text-[13px] leading-snug">{tk.delivery_address}</p>
        ) : null}
      </div>

      <ul className="hairline-t">
        {tk.lines.map((l, i) => {
          const qtyNum = Number(l.quantity);
          const isMultiQty = Number.isFinite(qtyNum) && qtyNum > 1;
          const tickable = !isReady && Boolean(l.line_id) && multi;
          const isDone = l.done && !isReady;
          const isMatch = hasFocusedPending && !l.done && allDayKey(l) === focusItemKey;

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
                <span
                  className={`block text-[17.5px] font-semibold leading-[1.22] tracking-[-0.012em] xl:text-[19px] 2xl:text-[20px] ${
                    isDone ? "line-through decoration-2" : ""
                  }`}
                >
                  <span>{l.item_name || l.name}</span>
                  {l.size ? (
                    <span className={`${styles.sizeTag} ${isDone ? styles.sizeTagDone : ""}`}>
                      {l.size}
                    </span>
                  ) : null}
                </span>

                {l.modifiers.length > 0 ? (
                  <span className="mt-0.5 block text-[14px] font-medium leading-snug text-[color:var(--ink-soft)] xl:text-[15px]">
                    {l.modifiers.join(" · ")}
                  </span>
                ) : null}

                {l.notes ? (
                  <span className={`${styles.itemNote} ${isDone ? styles.itemNoteDone : ""}`}>
                    <IconNote className="mt-0.5 h-3.5 w-3.5 shrink-0" />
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
                  className={styles.lineBtn}
                >
                  {body}
                </button>
              ) : (
                <div className={styles.lineStatic}>{body}</div>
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
          <p role="alert" className="notice notice-warn mb-2 px-3 py-2 text-[13.5px]">
            {notice}
          </p>
        ) : null}

        {tk.state === "new" ? (
          <button
            type="button"
            onClick={() => onMove(tk, "preparing")}
            disabled={busy}
            className={styles.ctaPrimary}
          >
            {busy ? t("Menyimpan…", "Saving…") : t("Mulai siapkan", "Start preparing")}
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
              <p className="ink-faint mt-1 text-center text-xs font-medium">
                {t("Ketuk item yang sudah jadi", "Tap finished items")}
              </p>
            </>
          ) : (
            <button
              type="button"
              onClick={() => onMove(tk, "ready")}
              disabled={busy}
              className={styles.ctaPrimary}
            >
              {busy ? (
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
            <p className="ink-faint mt-1.5 text-center text-xs font-medium tabular-nums">
              {t("Siap sejak", "Ready since")}{" "}
              {tk.state_since ? clockTime(tk.state_since, lang) : t("tadi", "earlier")}
              {tk.state_by ? ` · ${tk.state_by}` : ""}
            </p>
          </>
        ) : null}
      </div>
    </article>
  );
}
