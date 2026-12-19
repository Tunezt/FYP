"use client";

import { useEffect, useRef, useState } from "react";
import { api, ApiError, POS_PAIRING_KEY, POS_TOKEN_KEY } from "@/lib/api";
import { FormHint, missingText } from "@/components/FormHint";
import { Till } from "@/components/pos/Till";
import { ThemeToggle } from "@/components/ThemeToggle";
import { BrandMark } from "@/components/ui";
import { useLang } from "@/lib/i18n";

/** The till's own address (kasir-1). A tablet that has been set up goes
 *  straight to "Siapa yang jaga?". One that has not asks, once, for the
 *  owner's phone and PIN: that is what tells this browser which café it is the
 *  till for. No link to make, copy or send (kasir-2). */
export default function KasirPage() {
  // undefined = not read yet (nothing is drawn, so no flash of the wrong screen)
  const [pairing, setPairing] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    try {
      setPairing(localStorage.getItem(POS_PAIRING_KEY));
    } catch {
      setPairing(null);
    }
  }, []);

  if (pairing === undefined) return null;
  if (pairing)
    return (
      <Till
        pairingToken={pairing}
        onReset={() => {
          // Forget the old pairing and the cashier session that went with it;
          // the device's own key is kept.
          try {
            localStorage.removeItem(POS_PAIRING_KEY);
            localStorage.removeItem(POS_TOKEN_KEY);
          } catch {}
          setPairing(null);
        }}
      />
    );
  return <SetUpTill onPaired={setPairing} />;
}

function SetUpTill({ onPaired }: { onPaired: (token: string) => void }) {
  const { lang, isEn, setLang, t } = useLang();
  const [phone, setPhone] = useState("");
  const [pin, setPin] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const phoneRef = useRef<HTMLInputElement>(null);
  const pinRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = isEn ? "POS Setup" : "Kasir Poernama";
  }, [isEn]);

  const phoneDigits = phone.replace(/\D/g, "");
  const phoneInvalid = attempted && phoneDigits.length < 8;
  const pinInvalid = attempted && pin.length < 4;
  const ready = phoneDigits.length >= 8 && pin.length >= 4;

  async function pair() {
    if (busy) return;
    if (!ready) {
      setAttempted(true);
      if (phoneDigits.length < 8) phoneRef.current?.focus();
      else pinRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // The owner proves who they are, and the café's till link is fetched
      // with that proof. The owner's session is used for this one request and
      // never stored here: a till is not a way into the dashboard.
      const login = await api<{ registered: boolean; token: string | null }>("/auth/login-pin", { body: { phone, pin } });
      if (!login.token) {
        setError(t("Nomor ini belum terdaftar sebagai pemilik usaha.", "This phone number is not registered as a business owner."));
        return;
      }
      const res = await api<{ pairing_token: string }>("/auth/pos-pairing", { method: "POST", token: login.token });
      try {
        localStorage.setItem(POS_PAIRING_KEY, res.pairing_token);
      } catch {}
      onPaired(res.pairing_token);
    } catch (e) {
      setError(
        e instanceof ApiError
          ? e.detail
          : t("Tidak bisa terhubung ke server. Periksa internet lalu coba lagi.", "Could not connect to the server. Check your internet and try again.")
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-[100dvh] flex-col">
      <header className="flex items-center justify-between px-6 py-4">
        <span className="ink-soft text-sm font-medium">{t("Perangkat kasir", "POS terminal")}</span>
        <div className="flex items-center gap-2">
          <div className="segmented grid grid-cols-2 gap-[2px]" role="group" aria-label={t("Bahasa", "Language")}>
            <button type="button" onClick={() => setLang("id")} aria-pressed={!isEn} className="segmented-item min-h-[2.75rem] px-4 text-sm font-semibold">
              ID
            </button>
            <button type="button" onClick={() => setLang("en")} aria-pressed={isEn} className="segmented-item min-h-[2.75rem] px-4 text-sm font-semibold">
              EN
            </button>
          </div>
          <ThemeToggle scope="pos" className="h-11 w-11 rounded-xl" />
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center px-6 pb-14 pt-2">
        <div className="w-full max-w-[26rem] animate-scale-in">
          {!isEn && (
            <div className="flex justify-center">
              <BrandMark size="md" showWordmark name="Poernama" />
            </div>
          )}
          <h1 className={`${!isEn ? "mt-7" : ""} text-center text-[1.75rem] font-semibold tracking-[-0.024em]`}>{t("Siapkan kasir", "Set up POS")}</h1>
          <p className="ink-soft mx-auto mt-1.5 max-w-[21rem] text-center text-[15px] leading-relaxed">
            {t(
              "Sekali saja di tablet ini. Setelah itu kasir langsung terbuka di alamat ini.",
              "One-time setup on this tablet. After this, the POS opens directly at this address."
            )}
          </p>

          <div className="glass-card pos-pane mt-6 select-text p-6">
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nomor HP pemilik", "Owner phone number")}</span>
              <input
                ref={phoneRef}
                className="field h-[3.25rem] text-base font-medium tabular-nums"
                inputMode="tel"
                autoComplete="off"
                placeholder="0812 3456 7890"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  setAttempted(false);
                }}
                aria-required="true"
                aria-invalid={phoneInvalid || undefined}
                data-invalid={phoneInvalid || undefined}
                autoFocus
              />
            </label>
            <label className="mt-4 block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("PIN pemilik", "Owner PIN")}</span>
              <input
                ref={pinRef}
                className="field h-[3.25rem] text-center text-xl font-semibold tabular-nums tracking-[0.42em]"
                inputMode="numeric"
                type="password"
                autoComplete="off"
                maxLength={12}
                placeholder="••••"
                value={pin}
                onChange={(e) => {
                  setPin(e.target.value.replace(/\D/g, ""));
                  setAttempted(false);
                }}
                onKeyDown={(e) => e.key === "Enter" && void pair()}
                aria-required="true"
                aria-invalid={pinInvalid || undefined}
                data-invalid={pinInvalid || undefined}
              />
            </label>
            <button onClick={() => void pair()} disabled={busy} aria-disabled={!ready || undefined} className="btn-accent mt-5 min-h-[3.25rem] w-full text-[15px]">
              {busy ? t("Memeriksa…", "Checking…") : t("Jadikan perangkat ini kasir", "Pair this device as POS")}
            </button>
            {!busy && (
              <FormHint
                missing={missingText(
                  t("Isi", "Enter"),
                  [phoneDigits.length < 8 && t("nomor HP", "phone number"), pin.length < 4 && t("PIN (4 angka)", "4-digit PIN")],
                  lang
                )}
                className={attempted ? "!font-semibold !text-[color:var(--bad)]" : ""}
              />
            )}
            {error && (
              <p role="alert" className="notice notice-bad mt-4">
                {error}
              </p>
            )}
          </div>

          <p className="ink-soft mx-auto mt-5 max-w-[22rem] text-center text-[13px] leading-relaxed">
            {t(
              "Staf tidak perlu tahu PIN ini. Setelah disiapkan, mereka masuk dengan nama dan PIN masing-masing.",
              "Staff do not need this PIN. Once paired, they sign in with their own name and PIN."
            )}
          </p>
        </div>
      </main>
    </div>
  );
}
