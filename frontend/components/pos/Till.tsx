"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, POS_PAIRING_KEY, POS_TOKEN_KEY } from "@/lib/api";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { IconPlugOff } from "@/components/icons";
import { MoonSpinner } from "@/components/motion";
import { SellScreen } from "@/components/pos/SellScreen";
import { PosDoorFrame, PosPinPad, PosStaffPicker } from "@/components/pos/PosStaffDoor";
import type { PosBusiness, StaffLite } from "@/components/pos/StaffDoor";

type Screen =
  | { kind: "loading" }
  | { kind: "error"; message: string; unpaired?: boolean }
  | { kind: "pick-staff"; business: PosBusiness }
  // `notice` (M15-T12) is a 429 cooldown that says how long to wait.
  // `error` is a crisp inline line for a 401 wrong PIN so the pad never
  // clears silently while a cashier looks away.
  | { kind: "pin"; business: PosBusiness; staff: StaffLite; pin: string; shake: boolean; error?: string; notice?: string; retryAt?: number }
  | { kind: "sell"; staffName: string; businessName: string };

/** The till: who is on shift, their PIN, then the selling screen. Shown at
 *  /kasir for the café's paired tablet (kasir-1). */
export function Till({ pairingToken, onReset }: { pairingToken: string; onReset?: () => void }) {
  const { isEn, syncLang, t } = useLang();
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [posToken, setPosToken] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const boot = useCallback(async () => {
    setRetrying(true);
    try {
      const business = await api<PosBusiness>(`/pos/business/${pairingToken}`);
      syncLang(business.language_preference);
      const en = normalizeLang(business.language_preference) === "en";
      document.title = en ? `${business.business_name} POS` : `Kasir ${business.business_name}`;
      setScreen({ kind: "pick-staff", business });
    } catch (e: unknown) {
      const isUnpaired = e instanceof ApiError && (e.status === 401 || e.status === 404);
      setScreen({
        kind: "error",
        unpaired: isUnpaired,
        message:
          e instanceof ApiError
            ? e.detail
            : getActiveLang() === "en"
              ? "Check the till's Wi-Fi connection and tap Try again."
              : "Periksa koneksi Wi-Fi kasir, lalu ketuk Coba lagi.",
      });
    } finally {
      setRetrying(false);
    }
  }, [pairingToken, syncLang]);

  useEffect(() => {
    // Persist the pairing so this kiosk always boots into this business.
    localStorage.setItem(POS_PAIRING_KEY, pairingToken);
    void boot();
  }, [pairingToken, boot]);

  const tryPin = useCallback(
    async (staff: StaffLite, business: PosBusiness, pin: string) => {
      try {
        const res = await api<{ token: string; staff_name: string; business_name: string }>(
          "/pos/login",
          { body: { pairing_token: pairingToken, staff_id: staff.id, pin } }
        );
        localStorage.setItem(POS_TOKEN_KEY, res.token);
        setPosToken(res.token);
        setScreen({ kind: "sell", staffName: res.staff_name, businessName: res.business_name });
      } catch (e: unknown) {
        if (e instanceof ApiError && e.status === 401 && /^(Perangkat ini|This device)/i.test(e.detail)) {
          // Re-paired while this kiosk was open (M15-T8): no PIN will work here
          // again, so stop shaking the pad and say so.
          setScreen({ kind: "error", unpaired: true, message: e.detail });
          return;
        }
        const isCooldown = e instanceof ApiError && e.status === 429;
        const notice = isCooldown ? e.detail : undefined;
        const error = isCooldown
          ? undefined
          : getActiveLang() === "en"
            ? "Wrong PIN — try again"
            : "PIN salah — coba lagi";
        // The POS endpoint supplies the wait only in its localized message.
        const wait = notice?.match(/(\d+)\s+(detik|seconds?|menit|minutes?)\b/i);
        const retryAt = wait ? Date.now() + Number(wait[1]) * (/^m/i.test(wait[2]) ? 60000 : 1000) : undefined;
        setScreen({ kind: "pin", business, staff, pin: "", shake: true, error, notice, retryAt });
        window.setTimeout(
          () => setScreen((s) => (s.kind === "pin" ? { ...s, shake: false } : s)),
          480
        );
      }
    },
    [pairingToken]
  );

  if (screen.kind === "loading") {
    return (
      <PosDoorFrame>
        <div className="flex flex-col items-center gap-3 text-center">
          <MoonSpinner className="h-7 w-7 text-[color:var(--ink)]" />
          <p className="ink-soft text-base font-medium">{t("Menyiapkan kasir…", "Preparing POS…")}</p>
        </div>
      </PosDoorFrame>
    );
  }

  if (screen.kind === "error") {
    return (
      <PosDoorFrame>
        <div className="glass-card pos-pane w-full max-w-md px-8 py-9 text-center">
          <span
            className="surface-inset mx-auto flex h-14 w-14 items-center justify-center rounded-2xl text-[color:var(--ink-soft)]"
            style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
          >
            <IconPlugOff className="h-6 w-6" />
          </span>
          <h1 className="mt-4 text-xl font-semibold tracking-[-0.015em]">{t("Kasir belum terhubung", "POS not connected")}</h1>
          <p className="ink-soft mt-2 text-[15px] leading-relaxed">{screen.message}</p>
          {/* kasir-3: a tablet set up for a café that has since been re-paired or
              rebuilt must not be stuck here: it can try again, or be set up anew. */}
          <div className="mt-6 flex flex-col gap-2.5">
            <button onClick={() => window.location.reload()} className="btn-accent min-h-[3.125rem] w-full">
              {t("Coba lagi", "Try again")}
            </button>
            {onReset && (
              <button onClick={onReset} className="btn-quiet min-h-[3.125rem] w-full">
                {t("Siapkan ulang kasir di perangkat ini", "Re-pair POS on this device")}
              </button>
              {onReset && (
                <button
                  type="button"
                  onClick={onReset}
                  className={`${screen.unpaired ? "btn-accent" : "btn-quiet"} min-h-[3rem] w-full py-3 text-sm`}
                >
                  {t("Siapkan ulang kasir di perangkat ini", "Re-pair POS on this device")}
                </button>
              )}
            </div>
          </div>
        </div>
      </PosDoorFrame>
    );
  }

  if (screen.kind === "pick-staff") {
    return (
      <PosStaffPicker
        business={screen.business}
        title={t("Siapa yang jaga?", "Who's on shift?")}
        onPick={(s) => setScreen({ kind: "pin", business: screen.business, staff: s, pin: "", shake: false })}
      />
    );
  }

  if (screen.kind === "pin") {
    return (
      <PosPinPad
        business={screen.business}
        staff={screen.staff}
        pin={screen.pin}
        shake={screen.shake}
        error={screen.error}
        notice={screen.notice}
        retryAt={screen.retryAt}
        onBack={() => setScreen({ kind: "pick-staff", business: screen.business })}
        onDigit={(d) => {
          if (screen.pin.length >= 4 || (screen.retryAt && screen.retryAt > Date.now())) return;
          const pin = screen.pin + d;
          if (pin.length === 4) void tryPin(screen.staff, screen.business, pin);
          setScreen({ ...screen, pin, error: undefined, notice: undefined, retryAt: undefined });
        }}
        onDelete={() => setScreen({ ...screen, pin: screen.pin.slice(0, -1), error: undefined })}
      />
    );
  }

  return (
    <SellScreen
      posToken={posToken}
      pairingToken={pairingToken}
      staffName={screen.staffName}
      businessName={screen.businessName}
      onLock={() => {
        localStorage.removeItem(POS_TOKEN_KEY);
        setPosToken(null);
        api<PosBusiness>(`/pos/business/${pairingToken}`)
          .then((business) => {
            syncLang(business.language_preference);
            setScreen({ kind: "pick-staff", business });
          })
          .catch((e: unknown) =>
            setScreen({
              kind: "error",
              unpaired: e instanceof ApiError && (e.status === 401 || e.status === 404),
              message: e instanceof ApiError ? e.detail : t("Koneksi terputus. Periksa Wi-Fi lalu coba lagi.", "Connection lost. Check Wi-Fi and try again."),
            })
          );
      }}
    />
  );
}
