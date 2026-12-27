"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, POS_PAIRING_KEY, POS_TOKEN_KEY } from "@/lib/api";
import { setCafeClock } from "@/lib/cafe-clock";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { IconPlugOff } from "@/components/icons";
import { MoonSpinner } from "@/components/motion";
import { BrandMark } from "@/components/ui";
import { Arriving } from "@/components/taps";
import { SellScreen } from "@/components/pos/SellScreen";
import { PosDoorFrame, PosPinPad, PosStaffPicker } from "@/components/pos/PosStaffDoor";
import type { PosBusiness, StaffLite } from "@/components/pos/StaffDoor";

type Screen =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "pick-staff"; business: PosBusiness }
  // `notice` (M15-T12) is a 429 cooldown that says how long to wait.
  // `error` is a crisp inline line for a 401 wrong PIN so the pad never
  // clears silently while a cashier looks away.
  | { kind: "pin"; business: PosBusiness; staff: StaffLite; pin: string; shake: boolean; error?: string; notice?: string; retryAt?: number }
  | { kind: "sell"; staffId: string; staffName: string; businessName: string };

/** The till: who is on shift, their PIN, then the selling screen. Shown at
 *  /kasir for the café's paired tablet (kasir-1). */
export function Till({ pairingToken, onReset }: { pairingToken: string; onReset?: () => void }) {
  const { syncLang, t } = useLang();
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [posToken, setPosToken] = useState<string | null>(null);

  useEffect(() => {
    // Persist the pairing so this kiosk always boots into this business.
    localStorage.setItem(POS_PAIRING_KEY, pairingToken);
    api<PosBusiness>(`/pos/business/${pairingToken}`)
      .then((business) => {
        syncLang(business.language_preference); setCafeClock(business);
        const en = normalizeLang(business.language_preference) === "en";
        document.title = en ? `${business.business_name} POS` : `Kasir ${business.business_name}`;
        setScreen({ kind: "pick-staff", business });
      })
      .catch((e: unknown) =>
        setScreen({
          kind: "error",
          message:
            e instanceof ApiError
              ? e.detail
              : getActiveLang() === "en"
                ? "Could not connect to the server."
                : "Tidak bisa terhubung ke server.",
        })
      );
  }, [pairingToken, syncLang]);

  const tryPin = useCallback(
    async (staff: StaffLite, business: PosBusiness, pin: string) => {
      try {
        const res = await api<{ token: string; staff_name: string; business_name: string }>(
          "/pos/login",
          { body: { pairing_token: pairingToken, staff_id: staff.id, pin } }
        );
        localStorage.setItem(POS_TOKEN_KEY, res.token);
        setPosToken(res.token);
        setScreen({ kind: "sell", staffId: staff.id, staffName: res.staff_name, businessName: res.business_name });
      } catch (e: unknown) {
        if (e instanceof ApiError && e.status === 401 && /^(Perangkat ini|This device)/i.test(e.detail)) {
          // Re-paired while this kiosk was open (M15-T8): no PIN will work here
          // again, so stop shaking the pad and say so.
          setScreen({ kind: "error", message: e.detail });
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
          <BrandMark name="Poernama" showWordmark size="lg" className="mb-6 !w-[12.5rem]" />
          <MoonSpinner className="h-7 w-7 text-[color:var(--ink)]" />
          <p className="ink-soft text-base font-medium">{t("Menyiapkan kasir…", "Preparing POS…")}</p>
        </div>
      </PosDoorFrame>
    );
  }

  if (screen.kind === "error") {
    return (
      <PosDoorFrame brand="Poernama">
        <div className="till-card w-full max-w-md !rounded-[1.75rem] px-8 py-10 !text-center">
          <span className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-[color:var(--fill)]">
            <IconPlugOff className="h-6 w-6" />
          </span>
          <h1 className="mt-5 text-[26px] font-bold leading-tight tracking-[-0.025em]">{t("Kasir belum terhubung", "POS not connected")}</h1>
          <p className="ink-soft mt-2 text-[16px] font-medium leading-relaxed [text-wrap:balance]">{screen.message}</p>
          {/* kasir-3: a tablet set up for a café that has since been re-paired or
              rebuilt must not be stuck here: it can try again, or be set up anew. */}
          <div className="mt-6 flex flex-col gap-2.5">
            <button type="button" onClick={() => window.location.reload()} className="till-btn till-btn-lg w-full" data-tone="primary">
              {t("Coba lagi", "Try again")}
            </button>
            {onReset && (
              <button type="button" onClick={onReset} className="till-btn till-btn-lg w-full">
                {t("Siapkan ulang kasir di perangkat ini", "Re-pair POS on this device")}
              </button>
            )}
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
      <Arriving wait={false}>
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
      </Arriving>
    );
  }

  return (
    <SellScreen
      posToken={posToken}
      pairingToken={pairingToken}
      staffId={screen.staffId}
      staffName={screen.staffName}
      businessName={screen.businessName}
      onLock={() => {
        localStorage.removeItem(POS_TOKEN_KEY);
        // The token goes together with the till's screen. Dropped first, the till
        // would ask for everything once more without one, all refused.
        const leave = (next: Screen) => {
          setPosToken(null);
          setScreen(next);
        };
        api<PosBusiness>(`/pos/business/${pairingToken}`)
          .then((business) => {
            syncLang(business.language_preference); setCafeClock(business);
            leave({ kind: "pick-staff", business });
          })
          .catch((e: unknown) => leave({ kind: "error", message: e instanceof ApiError ? e.detail : t("Koneksi terputus.", "Connection lost.") }));
      }}
    />
  );
}
