"use client";

import { useEffect, useRef, useState } from "react";
import { api, ApiError, POS_PAIRING_KEY, POS_TOKEN_KEY } from "@/lib/api";
import { missingText } from "@/components/FormHint";
import { Hint } from "@/components/pos/parts";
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
      <header className="till-pad flex items-center justify-between py-3">
        <span className="ink-soft text-[15px] font-medium">{t("Perangkat kasir", "POS terminal")}</span>
        <div className="flex items-center gap-2">
          <div className="flex gap-1.5" role="group" aria-label={t("Bahasa", "Language")}>
            <button type="button" onClick={() => setLang("id")} aria-pressed={!isEn} className="till-btn">
              ID
            </button>
            <button type="button" onClick={() => setLang("en")} aria-pressed={isEn} className="till-btn">
              EN
            </button>
          </div>
          <ThemeToggle scope="pos" className="h-12 w-12" />
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center px-6 pb-14 pt-2">
        <div className="till-fade w-full max-w-[27rem]">
          {!isEn && (
            <div className="flex justify-center">
              <BrandMark size="md" showWordmark name="Poernama" />
            </div>
          )}
          <h1 className={`${!isEn ? "mt-7" : ""} text-center text-[36px] font-bold leading-tight tracking-[-0.03em]`}>{t("Siapkan kasir", "Set up POS")}</h1>
          <p className="ink-soft mx-auto mt-2 max-w-[24rem] text-center text-[17px] font-medium leading-relaxed">
            {t(
              "Sekali saja di tablet ini. Setelah itu kasir langsung terbuka di alamat ini.",
              "One-time setup on this tablet. After this, the POS opens directly at this address."
            )}
          </p>

          <div className="mt-8 select-text">
            <label className="block">
              <span className="mb-2 block text-[16px] font-semibold">{t("Nomor HP pemilik", "Owner phone number")}</span>
              <input
                ref={phoneRef}
                className="till-field !min-h-[4rem] !text-[20px] !font-semibold tabular-nums"
                inputMode="tel"
                autoComplete="off"
                placeholder="0812 3456 7890"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                aria-required="true"
                aria-invalid={phoneInvalid || undefined}
                autoFocus
              />
            </label>
            <label className="mt-4 block">
              <span className="mb-2 block text-[16px] font-semibold">{t("PIN pemilik", "Owner PIN")}</span>
              <input
                ref={pinRef}
                className="till-field !min-h-[4rem] !text-[22px] !font-bold tracking-[0.42em] placeholder:!text-[18px] placeholder:tracking-normal"
                inputMode="numeric"
                type="password"
                autoComplete="off"
                maxLength={12}
                placeholder={t("Masukkan PIN", "Enter PIN")}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                onKeyDown={(e) => e.key === "Enter" && void pair()}
                aria-required="true"
                aria-invalid={pinInvalid || undefined}
              />
            </label>
            <button onClick={() => void pair()} disabled={busy} aria-disabled={!ready || undefined} className="till-btn till-btn-lg mt-6 w-full" data-tone="primary">
              {busy ? t("Memeriksa…", "Checking…") : t("Jadikan perangkat ini kasir", "Pair this device as POS")}
            </button>
            {!busy && (
              <Hint
                missing={missingText(
                  t("Isi", "Enter"),
                  [phoneDigits.length < 8 && t("nomor HP", "phone number"), pin.length < 4 && t("PIN (4 angka)", "4-digit PIN")],
                  lang
                )}
                blocked={attempted}
              />
            )}
            {error && (
              <p role="alert" className="till-notice mt-4" data-tone="bad">
                {error}
              </p>
            )}
          </div>

          <p className="ink-soft mx-auto mt-5 max-w-[24rem] text-center text-[15px] font-medium leading-relaxed">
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
