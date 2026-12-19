"use client";

import { useEffect, useRef, useState } from "react";
import { IconBackspace, IconChevronLeft } from "@/components/icons";
import { MoonPhase } from "@/components/motion";
import { ThemeToggle } from "@/components/ThemeToggle";
import { BrandMark } from "@/components/ui";
import { initials } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import type { PosBusiness, StaffLite } from "@/components/pos/StaffDoor";

/** Live counter clock (24-hour, updates every 30s) paired with tonight's moon
 *  phase so an idle till reads like a dedicated Poernama counter terminal. */
function CounterClock() {
  const { isEn } = useLang();
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(id);
  }, []);
  if (!now) return <span className="h-5" aria-hidden />;
  const clock = now.toLocaleTimeString(isEn ? "en-GB" : "id-ID", { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = now.toLocaleDateString(isEn ? "en-US" : "id-ID", { weekday: "short", day: "numeric", month: "short" });
  return (
    <div className="flex items-center gap-2 text-sm tabular-nums">
      <MoonPhase date={now} className="ink-soft h-4 w-4" />
      <span className="font-semibold text-[color:var(--ink)]">{clock}</span>
      <span className="ink-soft">{day}</span>
    </div>
  );
}

export function PosDoorFrame({
  left,
  children,
}: {
  left?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-[100dvh] flex-col">
      <header className="flex items-center justify-between gap-4 px-6 py-3">
        <div className="min-w-0">{left ?? <CounterClock />}</div>
        <div className="flex items-center gap-3">
          {left && <CounterClock />}
          <ThemeToggle scope="pos" className="h-11 w-11 rounded-xl" />
        </div>
      </header>
      <main className="flex flex-1 items-center justify-center px-6 pb-8 pt-1">{children}</main>
    </div>
  );
}

function roleLabel(role: string, t: (id: string, en: string) => string): { text: string; tone: "good" | "quiet" } {
  if (role === "owner") return { text: t("Pemilik", "Owner"), tone: "good" };
  if (role === "manager") return { text: t("Manajer", "Manager"), tone: "quiet" };
  return { text: t("Kasir", "Staff"), tone: "quiet" };
}

/** Till-only staff picker (leaves shared StaffDoor.tsx untouched for kitchen).
 *  Adapts grid columns to the team size so 4 staff sit balanced (no lone orphan). */
export function PosStaffPicker({
  business,
  title,
  onPick,
}: {
  business: PosBusiness;
  title: string;
  onPick: (s: StaffLite) => void;
}) {
  const { t } = useLang();
  const n = business.staff.length;
  const gridClass =
    n === 1
      ? "mx-auto max-w-[14rem] grid-cols-1"
      : n === 2
        ? "mx-auto max-w-[29rem] grid-cols-2"
        : n === 4
          ? "grid-cols-2 lg:grid-cols-4"
          : "grid-cols-2 sm:grid-cols-3";
  const wrapClass = n === 4 ? "max-w-[52rem]" : "max-w-[44rem]";

  return (
    <PosDoorFrame>
      <div className={`w-full ${wrapClass} animate-fade-up`}>
        <div className="flex justify-center">
          <BrandMark name={business.business_name} showWordmark={business.business_name === "Poernama"} size="md" />
        </div>
        <h1 className="mt-7 text-center text-[2rem] font-semibold tracking-[-0.025em]">{title}</h1>
        <p className="ink-soft mt-1 text-center text-[15px]">
          {t("Ketuk nama Anda untuk membuka layar kasir", "Tap your name to unlock the till")}
        </p>

        <div className={`mt-9 grid gap-4 ${gridClass}`}>
          {business.staff.map((s) => {
            const badge = roleLabel(s.role, t);
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => onPick(s)}
                className="glass-card pos-staff-card flex min-h-[11.5rem] flex-col items-center justify-center gap-3 px-4 py-7 text-center"
              >
                <span
                  className="flex h-16 w-16 items-center justify-center rounded-full text-xl font-semibold tracking-[-0.01em]"
                  style={{ background: "var(--surface-inset)", color: "var(--ink)", boxShadow: "inset 0 0 0 1px var(--border)" }}
                >
                  {initials(s.name)}
                </span>
                <div className="min-w-0">
                  <span className="block truncate text-[17px] font-semibold leading-snug">{s.name}</span>
                  <span className={`mt-1.5 ${badge.tone === "good" ? "pill-good" : "pill-quiet"}`}>{badge.text}</span>
                </div>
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
      left={
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="btn-quiet min-h-[2.75rem] gap-1.5 px-3.5 py-2 text-sm"
          >
            <IconChevronLeft className="h-4 w-4" />
            {t("Ganti staf", "Switch staff")}
          </button>
          <BrandMark name={business.business_name} showWordmark={business.business_name === "Poernama"} size="sm" className="hidden w-[132px] sm:inline-block" />
        </div>
      }
    >
      <div className="w-full max-w-sm animate-scale-in text-center">
        <span
          className="mx-auto flex h-14 w-14 items-center justify-center rounded-full text-lg font-semibold xl:h-16 xl:w-16 xl:text-xl"
          style={{ background: "var(--surface)", color: "var(--ink)", boxShadow: "inset 0 0 0 1px var(--border)" }}
        >
          {initials(staff.name)}
        </span>
        <div className="mt-3 flex items-center justify-center gap-2">
          <h1 className="text-2xl font-semibold tracking-[-0.02em]">{t(`Halo, ${staff.name}`, `Hi, ${staff.name}`)}</h1>
          <span className={badge.tone === "good" ? "pill-good" : "pill-quiet"}>{badge.text}</span>
        </div>

        {/* Fixed-height slot prevents the keypad from shifting on error/cooldown. */}
        <div className="mt-1.5 flex min-h-[2.75rem] items-center justify-center">
          {locked || (notice && !retryAt) ? (
            <p className="notice notice-bad max-w-xs py-2 text-[13px] leading-snug tabular-nums" role="alert">
              {locked ? (
                <>
                  {t("PIN terkunci. Coba lagi dalam ", "PIN locked. Try again in ")}
                  <span role="timer" className="ml-1 font-semibold">{countdown}</span>
                </>
              ) : notice}
            </p>
          ) : error ? (
            <p className="text-sm font-semibold text-[color:var(--bad)]" role="status" aria-live="polite">
              {error}
            </p>
          ) : (
            <p className="ink-soft text-[15px]">{t("Masukkan PIN 4 angka", "Enter 4-digit PIN")}</p>
          )}
        </div>

        <div
          className={`mt-2 flex justify-center gap-4 ${shake ? "shake" : ""}`}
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

        <div className="mx-auto mt-5 grid w-fit grid-cols-3 place-items-center gap-x-5 gap-y-3.5 xl:mt-6">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
            <button key={d} type="button" onClick={() => onDigit(d)} disabled={locked} data-muted={locked || undefined} className="pos-pin-key">
              {d}
            </button>
          ))}
          <button
            type="button"
            onClick={onBack}
            className="pos-pin-action text-[15px] font-semibold"
          >
            {t("Batal", "Cancel")}
          </button>
          <button type="button" onClick={() => onDigit("0")} disabled={locked} data-muted={locked || undefined} className="pos-pin-key">
            0
          </button>
          <button
            type="button"
            onClick={onDelete}
            disabled={locked}
            aria-label={t("hapus", "delete")}
            className="pos-pin-action"
          >
            <IconBackspace className="h-7 w-7" />
          </button>
        </div>
      </div>
    </PosDoorFrame>
  );
}
