"use client";

import { useEffect, useRef, useState } from "react";
import { IconBackspace } from "@/components/icons";
import { MoonPhase } from "@/components/motion";
import { ThemeToggle } from "@/components/ThemeToggle";
import { BrandMark } from "@/components/ui";
import { cafeZone, useCafeClock } from "@/lib/cafe-clock";
import { initials } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { clockTime } from "@/lib/pos";
import type { PosBusiness, StaffLite } from "@/components/pos/StaffDoor";

/** Live counter clock (24-hour, updates every 30s) paired with tonight's moon
 *  phase so an idle till reads like a dedicated Poernama counter terminal. */
function CounterClock() {
  const { lang, isEn } = useLang();
  useCafeClock();
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(id);
  }, []);
  if (!now) return <span className="h-5" aria-hidden />;
  const clock = clockTime(now.toISOString(), lang);
  const day = now.toLocaleDateString(isEn ? "en-US" : "id-ID", { weekday: "short", day: "numeric", month: "short", timeZone: cafeZone() });
  return (
    <div className="flex items-center gap-2 text-[15px] font-medium tabular-nums">
      <MoonPhase date={now} className="ink-soft h-4 w-4" />
      <span className="font-semibold text-[color:var(--ink)]">{clock}</span>
      <span className="ink-soft max-sm:hidden">{day}</span>
    </div>
  );
}

export function PosDoorFrame({
  left,
  brand,
  children,
}: {
  left?: React.ReactNode;
  /** Whose till this is, in the middle of the bar. Left out where the screen
   *  itself already opens with the mark. */
  brand?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-[100dvh] flex-col">
      <header className="till-pad grid min-h-[4.5rem] grid-cols-[1fr_auto_1fr] items-center gap-3 py-3">
        <div className="min-w-0">{left ?? <CounterClock />}</div>
        <div className="flex justify-center">
          {brand && <BrandMark name={brand} showWordmark={brand === "Poernama"} size="sm" className={brand === "Poernama" ? "!w-[6.5rem] sm:!w-[9.375rem]" : "!w-auto max-w-[7rem] sm:max-w-[12rem]"} />}
        </div>
        <div className="flex items-center justify-end gap-3">
          {left && <CounterClock />}
          <ThemeToggle scope="pos" className="h-12 w-12" />
        </div>
      </header>
      <main className="flex flex-1 items-center justify-center px-6 pb-8 pt-1">{children}</main>
    </div>
  );
}

function roleLabel(role: string, t: (id: string, en: string) => string): { text: string; tone: "good" | "quiet" } {
  if (role === "owner") return { text: t("Pemilik", "Owner"), tone: "good" };
  if (role === "manager") return { text: t("Manajer", "Manager"), tone: "quiet" };
  return { text: t("Staf", "Staff"), tone: "quiet" };
}

/** Till-only staff picker (leaves shared StaffDoor.tsx untouched for kitchen).
 *  Adapts grid columns to the team size so 4 staff sit balanced (no lone orphan). */
export function PosStaffPicker({
  business,
  title,
  note,
  onPick,
}: {
  business: PosBusiness;
  title: string;
  /** Why the till is back at this door, when nobody locked it. */
  note?: string;
  onPick: (s: StaffLite) => void;
}) {
  const { t } = useLang();
  // One row up to five people; more wrap, still centred.
  return (
    <PosDoorFrame>
      <div className="till-fade w-full max-w-[60rem]">
        <div className="flex justify-center">
          <BrandMark name={business.business_name} showWordmark={business.business_name === "Poernama"} size="lg" className="!w-auto max-w-[14rem]" />
        </div>
        <h1 className="mt-10 text-center text-[38px] font-bold leading-tight tracking-[-0.03em]">{title}</h1>
        <p className="ink-soft mt-1.5 text-center text-[17px] font-medium">
          {t("Ketuk nama Anda untuk membuka layar kasir", "Tap your name to unlock the till")}
        </p>
        {note && (
          <p role="alert" className="till-notice mx-auto mt-5 w-fit max-w-[34rem] text-center" data-tone="bad">
            {note}
          </p>
        )}

        <div className="mt-10 flex flex-wrap justify-center gap-5">
          {business.staff.map((s) => {
            const badge = roleLabel(s.role, t);
            return (
              <button key={s.id} type="button" onClick={() => onPick(s)} className="till-card !w-[13.25rem] !rounded-[1.5rem] px-4 pb-7 pt-10 !text-center">
                <span className="till-face h-[5.25rem] w-[5.25rem] text-[26px]">
                  {initials(s.name)}
                </span>
                <span className="mt-5 block truncate text-[22px] font-bold tracking-[-0.02em]">{s.name}</span>
                <span className="till-pill mt-2.5" data-tone={badge.tone === "good" ? "good" : undefined}>
                  {badge.text}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </PosDoorFrame>
  );
}

/** Till-only PIN pad with true-circle tactile keys, explicit inline error on
 *  wrong PIN (no silent blank reset), and a fixed-height status slot so a 429
 *  cooldown banner never jumps the keypad under a cashier's finger. */
export function PosPinPad({
  business,
  staff,
  pin,
  shake,
  error,
  notice,
  retryAt,
  onDigit,
  onDelete,
  onBack,
}: {
  business: PosBusiness;
  staff: StaffLite;
  pin: string;
  shake: boolean;
  /** Short 401 feedback ("PIN salah — coba lagi"). */
  error?: string;
  /** 429 cooldown message rendered with role="alert". */
  notice?: string;
  retryAt?: number;
  onDigit: (d: string) => void;
  onDelete: () => void;
  onBack: () => void;
}) {
  const { t } = useLang();
  const keys = useRef({ onDigit, onDelete, onBack });
  keys.current = { onDigit, onDelete, onBack };
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (/^[0-9]$/.test(e.key)) keys.current.onDigit(e.key);
      else if (e.key === "Backspace") keys.current.onDelete();
      else if (e.key === "Escape") keys.current.onBack();
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const badge = roleLabel(staff.role, t);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!retryAt) {
      setSeconds(0);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
      setSeconds(left);
      if (!left) window.clearInterval(timer);
    };
    const timer = window.setInterval(tick, 1000);
    tick();
    return () => window.clearInterval(timer);
  }, [retryAt]);
  const locked = retryAt ? seconds > 0 : Boolean(notice);
  const countdown = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const showErrorDots = Boolean(error) && pin.length === 0 && shake;

  return (
    <PosDoorFrame
      brand={business.business_name}
      left={
        <div className="flex items-center gap-3">
          <button type="button" onClick={onBack} className="till-btn !bg-[color:var(--till-raise)]">
            {t("Ganti staf", "Switch staff")}
          </button>
        </div>
      }
    >
      <div className="till-fade w-full max-w-md text-center">
        <span className="till-face h-[4.5rem] w-[4.5rem] text-[23px] [@media(max-height:760px)]:h-14 [@media(max-height:760px)]:w-14 [@media(max-height:760px)]:text-[19px]">
          {initials(staff.name)}
        </span>
        <div className="mt-3 flex items-center justify-center gap-2.5">
          <h1 className="text-[28px] font-bold leading-tight tracking-[-0.025em]">{t(`Halo, ${staff.name}`, `Hi, ${staff.name}`)}</h1>
          <span className="till-pill" data-tone={badge.tone === "good" ? "good" : undefined}>{badge.text}</span>
        </div>

        {/* Fixed-height slot prevents the keypad from shifting on error/cooldown. */}
        <div className="mt-1.5 flex min-h-[2.75rem] items-center justify-center">
          {locked || (notice && !retryAt) ? (
            <p className="till-notice !py-2 leading-snug tabular-nums" data-tone="bad" role="alert">
              {locked ? (
                <>
                  {t("PIN terkunci. Coba lagi dalam ", "PIN locked. Try again in ")}
                  <span role="timer" className="ml-1 font-semibold">{countdown}</span>
                </>
              ) : notice}
            </p>
          ) : error ? (
            <p className="text-[17px] font-semibold text-[color:var(--bad)]" role="status" aria-live="polite">
              {error}
            </p>
          ) : (
            <p className="ink-soft text-[17px] font-medium">{t("Masukkan PIN 4 angka", "Enter 4-digit PIN")}</p>
          )}
        </div>

        <div
          className={`mt-2 flex justify-center gap-5 ${shake ? "shake" : ""}`}
          role="img"
          aria-label={t(`${pin.length} dari 4 angka`, `${pin.length} of 4 digits`)}
        >
          {[0, 1, 2, 3].map((i) => (
            <span
              key={i}
              className="pin-dot"
              data-filled={i < pin.length}
              data-error={showErrorDots || undefined}
            />
          ))}
        </div>

        <div className="mx-auto mt-5 grid w-fit grid-cols-3 place-items-center gap-3">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
            <button key={d} type="button" onClick={() => onDigit(d)} disabled={locked} className="till-key">
              {d}
            </button>
          ))}
          <button
            type="button"
            onClick={onBack}
            data-plain="true" className="till-key"
          >
            {t("Batal", "Cancel")}
          </button>
          <button type="button" onClick={() => onDigit("0")} disabled={locked} className="till-key">
            0
          </button>
          <button
            type="button"
            onClick={onDelete}
            disabled={locked}
            aria-label={t("hapus", "delete")}
            data-plain="true"
            className="till-key"
          >
            <IconBackspace className="h-7 w-7" />
          </button>
        </div>
      </div>
    </PosDoorFrame>
  );
}
