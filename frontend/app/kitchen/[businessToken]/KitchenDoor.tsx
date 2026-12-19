"use client";

import { useEffect, useRef, useState } from "react";
import { IconBackspace, IconPlugOff } from "@/components/icons";
import { MoonSpinner } from "@/components/motion";
import { BrandMark } from "@/components/ui";
import type { PosBusiness, StaffLite } from "@/components/pos/StaffDoor";
import { initials } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { clockTime } from "@/lib/pos";
import { IconRefresh } from "./KitchenIcons";
import styles from "./kitchen.module.css";

function useWallClock() {
  const { lang } = useLang();
  const [label, setLabel] = useState("");

  useEffect(() => {
    const update = () => setLabel(clockTime(new Date().toISOString(), lang));
    update();
    const id = window.setInterval(update, 15000);
    return () => window.clearInterval(id);
  }, [lang]);

  return label;
}

function roleLabel(role: string, t: (id: string, en: string) => string): string {
  switch (role) {
    case "owner":
      return t("Pemilik", "Owner");
    case "manager":
      return t("Manajer", "Manager");
    case "cashier":
      return t("Kasir", "Cashier");
    default:
      return t("Staf", "Staff");
  }
}

function staffGridClass(count: number): string {
  if (count <= 1) return "max-w-[14rem] grid-cols-1";
  if (count === 2) return "max-w-[30rem] grid-cols-2";
  if (count === 3) return "max-w-[44rem] grid-cols-2 sm:grid-cols-3";
  if (count === 4) return "max-w-[54rem] grid-cols-2 md:grid-cols-4";
  if (count <= 6) return "max-w-[46rem] grid-cols-2 sm:grid-cols-3";
  return "max-w-[58rem] grid-cols-2 sm:grid-cols-3 lg:grid-cols-4";
}

function DoorFrame({
  businessName,
  showBrandInBar = true,
  children,
}: {
  businessName?: string;
  showBrandInBar?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useLang();
  const clock = useWallClock();
  const isPoernama = !businessName || businessName.trim().toLowerCase() === "poernama";

  return (
    <div className={styles.doorShell}>
      <header className={styles.doorTop}>
        <div className={styles.doorBrand}>
          {businessName && showBrandInBar ? (
            <>
              <BrandMark
                name={businessName}
                showWordmark={isPoernama}
                size="sm"
                className={isPoernama ? "!w-[120px] text-[color:var(--shell-ink)]" : "text-[color:var(--shell-ink)]"}
              />
              <span className={styles.shellDivider} aria-hidden />
            </>
          ) : null}
          <span className={styles.stationTag}>{t("Layar dapur", "Kitchen display")}</span>
        </div>
        {clock ? (
          <p className={`${styles.doorClock} tabular-nums`} aria-label={t("Jam sekarang", "Current time")}>
            {clock}
          </p>
        ) : (
          <span />
        )}
      </header>
      <main className={styles.doorMain}>{children}</main>
    </div>
  );
}

export function KitchenStaffPicker({
  business,
  onPick,
}: {
  business: PosBusiness;
  onPick: (s: StaffLite) => void;
}) {
  const { t } = useLang();
  const isPoernama = business.business_name.trim().toLowerCase() === "poernama";

  return (
    <DoorFrame businessName={business.business_name} showBrandInBar={false}>
      <div className="w-full max-w-[60rem] text-center">
        <div className="mb-7 flex justify-center">
          <BrandMark
            name={business.business_name}
            showWordmark={isPoernama}
            size="md"
            className="text-[color:var(--ink)]"
          />
        </div>
        <h1 className="display-voice text-[2rem] font-semibold leading-tight tracking-[-0.025em] sm:text-[2.25rem]">
          {t("Siapa yang jaga dapur?", "Who's in the kitchen?")}
        </h1>
        <p className="ink-soft mt-2 text-base">
          {t("Pilih nama, lalu masukkan PIN staf 4 angka.", "Choose your name, then enter your 4-digit staff PIN.")}
        </p>

        <div className={`mx-auto mt-10 grid gap-4 ${staffGridClass(business.staff.length)}`}>
          {business.staff.map((s) => {
            const isOwner = s.role === "owner";
            return (
              <button key={s.id} type="button" onClick={() => onPick(s)} className={styles.staffCard}>
                <span className={`${styles.staffAvatar} ${isOwner ? styles.staffAvatarOwner : ""}`}>
                  {initials(s.name)}
                </span>
                <span className="max-w-full truncate text-[1.1875rem] font-semibold tracking-[-0.015em]">
                  {s.name}
                </span>
                <span className={styles.staffRoleSlot}>
                  {isOwner ? (
                    <span className={styles.ownerRolePill}>{roleLabel(s.role, t)}</span>
                  ) : (
                    <span className="ink-faint text-[13px] font-medium">{roleLabel(s.role, t)}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </DoorFrame>
  );
}

export function KitchenPinPad({
  businessName,
  staff,
  pin,
  shake,
  notice,
  onDigit,
  onDelete,
  onBack,
}: {
  businessName: string;
  staff: StaffLite;
  pin: string;
  shake: boolean;
  notice?: string;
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

  const isOwner = staff.role === "owner";

  return (
    <DoorFrame businessName={businessName}>
      <div className="w-full max-w-[23rem] text-center">
        <span className={`${styles.staffAvatar} ${isOwner ? styles.staffAvatarOwner : ""} mx-auto`}>
          {initials(staff.name)}
        </span>
        <h1 className="display-voice mt-4 text-[1.75rem] font-semibold tracking-[-0.02em]">
          {t(`Halo, ${staff.name}`, `Hi, ${staff.name}`)}
        </h1>

        <p className="ink-soft mt-1.5 text-base">
          {t("Masukkan PIN 4 angka", "Enter 4-digit PIN")}
        </p>

        <div
          className={`mt-6 flex justify-center gap-4 ${shake ? "shake" : ""}`}
          role="img"
          aria-label={t(`${pin.length} dari 4 angka`, `${pin.length} of 4 digits`)}
        >
          {[0, 1, 2, 3].map((i) => (
            <span key={i} className={styles.pinDot} data-filled={i < pin.length} />
          ))}
        </div>

        <div className={styles.pinFeedback}>
          {notice ? (
            <p className={styles.pinError} role="alert">
              {notice}
            </p>
          ) : null}
        </div>

        <div className="mx-auto mt-2 grid max-w-[21rem] grid-cols-3 gap-3.5">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
            <button key={d} type="button" onClick={() => onDigit(d)} className={`${styles.pinKey} ${styles.brandNum}`}>
              {d}
            </button>
          ))}
          <button type="button" onClick={onBack} className={styles.pinKeyUtil}>
            {t("Batal", "Cancel")}
          </button>
          <button type="button" onClick={() => onDigit("0")} className={`${styles.pinKey} ${styles.brandNum}`}>
            0
          </button>
          <button
            type="button"
            onClick={onDelete}
            aria-label={t("Hapus", "Delete")}
            className={styles.pinKeyUtil}
          >
            <IconBackspace className="h-7 w-7" />
          </button>
        </div>
      </div>
    </DoorFrame>
  );
}

export function KitchenBootError({
  detail,
  onRetry,
}: {
  detail: string;
  onRetry: () => void;
}) {
  const { t } = useLang();
  return (
    <DoorFrame>
      <div className={styles.bootCard} role="alert">
        <span className="surface-inset ink-soft mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-[color:var(--border)]">
          <IconPlugOff className="h-7 w-7" />
        </span>
        <h1 className="text-[1.375rem] font-semibold tracking-[-0.02em]">
          {t("Layar dapur tidak bisa dibuka", "Kitchen display unavailable")}
        </h1>
        <p className="ink-soft mt-2 text-base leading-relaxed">{detail}</p>
        <button type="button" onClick={onRetry} className="btn-accent mt-6 min-h-[3.25rem] px-6 text-base">
          <IconRefresh className="h-5 w-5" />
          {t("Coba lagi", "Try again")}
        </button>
      </div>
    </DoorFrame>
  );
}

export function KitchenLoading() {
  const { t } = useLang();
  return (
    <DoorFrame>
      <div className="flex flex-col items-center gap-4 text-center" aria-busy="true" role="status">
        <MoonSpinner className="h-9 w-9 text-[color:var(--ink)]" />
        <p className="ink-soft text-lg font-medium">{t("Menyiapkan layar dapur…", "Preparing kitchen display…")}</p>
      </div>
    </DoorFrame>
  );
}
