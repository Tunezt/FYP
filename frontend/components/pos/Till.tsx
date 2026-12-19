"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, POS_PAIRING_KEY, POS_TOKEN_KEY } from "@/lib/api";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { IconPlugOff, IconRefresh } from "@/components/icons";
import { MoonSpinner } from "@/components/motion";
import { BrandMark } from "@/components/ui";
import { SellScreen } from "@/components/pos/SellScreen";
import { Center, PinPad, StaffPicker, type PosBusiness, type StaffLite } from "@/components/pos/StaffDoor";
type Screen =
  | { kind: "loading" }
  | { kind: "error"; message: string; unpaired?: boolean }
  | { kind: "pick-staff"; business: PosBusiness }
  // `notice` (M15-T12) is why the last attempt failed when it was not simply
  // the wrong PIN — a cooldown that says how long to wait. Shaking the pad
  // silently for the fifth time is how a cashier decides the tablet is broken.
  | { kind: "pin"; business: PosBusiness; staff: StaffLite; pin: string; shake: boolean; notice?: string }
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
        // A cooldown (M15-T12) is not a wrong PIN, and the difference matters:
        // the right PIN will not work either until the wait is over, so say so
        // rather than letting the cashier keep trying the one they know.
        const notice = e instanceof ApiError && e.status === 429 ? e.detail : undefined;
        setScreen({ kind: "pin", business, staff, pin: "", shake: true, notice });
        setTimeout(
          () =>
            setScreen((s) => (s.kind === "pin" ? { ...s, shake: false } : s)),
          500
        );
      }
    },
    [pairingToken]
  );

  if (screen.kind === "loading") {
    return (
      <Center>
        <div className="flex flex-col items-center px-6 text-center">
          <BrandMark size="sm" showWordmark={!isEn} name={isEn ? "Cafe Hub POS" : "Poernama"} className={`mb-6 ${isEn ? "" : "!w-[144px]"}`} />
          <div className="glass-card flex min-w-[18rem] flex-col items-center px-8 py-7" role="status" aria-busy="true">
            <MoonSpinner className="h-6 w-6 text-[color:var(--ink)]" />
            <p className="mt-3.5 text-base font-semibold tracking-[-0.01em]">{t("Menyiapkan kasir…", "Preparing POS…")}</p>
            <p className="ink-soft mt-1 text-sm">{t("Memuat daftar staf dan menu toko.", "Loading staff list and shop menu.")}</p>
          </div>
        </div>
      </Center>
    );
  }

  if (screen.kind === "error") {
    return (
      <Center>
        <div className="mx-6 w-full max-w-md">
          <div className="mb-6 flex justify-center">
            <BrandMark size="sm" showWordmark={!isEn} name={isEn ? "Cafe Hub POS" : "Poernama"} className={isEn ? "" : "!w-[144px]"} />
          </div>
          <div className="glass-card px-8 py-9 text-center" role="alert">
            <span
              className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl"
              style={{ background: "var(--bad-bg)", color: "var(--bad)" }}
              aria-hidden
            >
              <IconPlugOff className="h-6 w-6" />
            </span>
            <h1 className="mt-4 text-xl font-semibold tracking-[-0.015em]">
              {screen.unpaired
                ? t("Tautan kasir tidak berlaku", "POS link unavailable")
                : t("Kasir belum terhubung", "POS not connected")}
            </h1>
            <p className="ink-soft mx-auto mt-2 max-w-xs text-[15px] leading-relaxed">{screen.message}</p>
            {/* kasir-3: keep the safe retry action primary so a hurried cashier
                never accidentally unpairs the tablet during a brief Wi-Fi drop. */}
            <div className="mt-6 flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => void boot()}
                disabled={retrying}
                className={`${screen.unpaired ? "btn-quiet" : "btn-accent"} min-h-[3.25rem] w-full py-3`}
              >
                {retrying ? (
                  <>
                    <MoonSpinner /> {t("Menghubungkan…", "Reconnecting…")}
                  </>
                ) : (
                  <>
                    <IconRefresh className="h-4 w-4" /> {t("Coba lagi", "Try again")}
                  </>
                )}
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
      </Center>
    );
  }

  if (screen.kind === "pick-staff") {
    return (
      <StaffPicker
        business={screen.business}
        title={t("Siapa yang jaga?", "Who's on shift?")}
        onPick={(s) => setScreen({ kind: "pin", business: screen.business, staff: s, pin: "", shake: false })}
      />
    );
  }

  if (screen.kind === "pin") {
    return (
      <PinPad
        staff={screen.staff}
        pin={screen.pin}
        shake={screen.shake}
        notice={screen.notice}
        onBack={() => setScreen({ kind: "pick-staff", business: screen.business })}
        onDigit={(d) => {
          if (screen.pin.length >= 4) return;
          const pin = screen.pin + d;
          if (pin.length === 4) {
            void tryPin(screen.staff, screen.business, pin);
            setScreen({ ...screen, pin });
          } else {
            setScreen({ ...screen, pin });
          }
        }}
        onDelete={() => setScreen({ ...screen, pin: screen.pin.slice(0, -1) })}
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
            // A device the owner has re-paired (M15-T8) answers with its own
            // message; showing "Koneksi terputus" would send staff to check
            // the WiFi for something the WiFi cannot fix.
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

