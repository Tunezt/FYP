"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, POS_PAIRING_KEY, POS_TOKEN_KEY, sayFailure, SIGNED_OUT, type SignedOut } from "@/lib/api";
import { setCafeClock } from "@/lib/cafe-clock";
import { useTryAgain } from "@/lib/hooks";
import { normalizeLang, useLang } from "@/lib/i18n";
import { IconPlugOff } from "@/components/icons";
import { MoonSpinner } from "@/components/motion";
import { BrandMark } from "@/components/ui";
import { Arriving } from "@/components/taps";
import { SellScreen } from "@/components/pos/SellScreen";
import { PosDoorFrame, PosPinPad, PosStaffPicker } from "@/components/pos/PosStaffDoor";
import type { PosBusiness, StaffLite } from "@/components/pos/StaffDoor";

type Screen =
  | { kind: "loading" }
  // `wait`: the server could not be reached. Asked again by itself.
  | { kind: "error"; message: string; wait: boolean; note?: string }
  | { kind: "pick-staff"; business: PosBusiness; note?: string }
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

  /** To the door: who is on? `note` says why, when nobody asked for it. */
  const openDoor = useCallback(
    async (note?: string) => {
      let next: Screen;
      try {
        const business = await api<PosBusiness>(`/pos/business/${pairingToken}`);
        syncLang(business.language_preference);
        setCafeClock(business);
        const en = normalizeLang(business.language_preference) === "en";
        document.title = en ? `${business.business_name} POS` : `Kasir ${business.business_name}`;
        next = { kind: "pick-staff", business, note };
      } catch (e: unknown) {
        next = { kind: "error", message: sayFailure(e, t("Tidak bisa terhubung ke server.", "Could not connect to the server.")), wait: !(e instanceof ApiError && e.decided), note };
      }
      // The token goes together with the till's screen. Dropped first, the till
      // would ask for everything once more without one, all refused.
      localStorage.removeItem(POS_TOKEN_KEY);
      setPosToken(null);
      setScreen(next);
    },
    [pairingToken, syncLang, t]
  );
  useEffect(() => {
    // Persist the pairing so this kiosk always boots into this business.
    localStorage.setItem(POS_PAIRING_KEY, pairingToken);
    void openDoor();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairingToken]);
  useTryAgain(screen.kind === "error" && screen.wait, () => void openDoor(screen.kind === "error" ? screen.note : undefined));

  // The login ended, or this cashier was switched off. The order being typed is
  // kept on the tablet (tillDraft) and comes back after the next PIN.
  useEffect(() => {
    if (screen.kind !== "sell" || !posToken) return;
    let once = false;
    const out = (e: Event) => {
      const { token, why } = (e as CustomEvent<SignedOut>).detail;
      if (once || token !== posToken) return;
      once = true;
      void openDoor(`${why.replace(/[.\s]*$/, ".")} ${t("Pesanan yang belum selesai tetap tersimpan di sini.", "The unfinished order is kept here.")}`);
    };
    window.addEventListener(SIGNED_OUT, out);
    return () => window.removeEventListener(SIGNED_OUT, out);
  }, [screen.kind, posToken, openDoor, t]);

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
          setScreen({ kind: "error", message: e.detail, wait: false });
          return;
        }
        const isCooldown = e instanceof ApiError && e.status === 429;
        const notice = isCooldown ? e.detail : undefined;
        // Only a PIN that was looked at can be wrong: no connection is not.
        const wrong = t("PIN salah — coba lagi", "Wrong PIN — try again");
        const error = isCooldown ? undefined : e instanceof ApiError && e.status === 401 ? wrong : sayFailure(e, t("Belum bisa masuk. Coba lagi.", "Could not sign in. Try again."));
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
    [pairingToken, t]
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
        note={screen.note}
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
      onLock={() => void openDoor()}
    />
  );
}
