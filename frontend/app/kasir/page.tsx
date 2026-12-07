"use client";

import { useEffect, useState } from "react";
import { api, ApiError, POS_PAIRING_KEY, POS_TOKEN_KEY } from "@/lib/api";
import { FormHint, missingText } from "@/components/FormHint";
import { Till } from "@/components/pos/Till";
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = isEn ? "POS Setup" : "Kasir Poernama";
  }, [isEn]);

  const ready = phone.replace(/\D/g, "").length >= 8 && pin.length >= 4;

  async function pair() {
    if (!ready || busy) return;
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
      setError(e instanceof ApiError ? e.detail : t("Tidak bisa terhubung ke server. Periksa internet lalu coba lagi.", "Could not connect to the server. Check your internet and try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm animate-scale-in">
        <div className="flex justify-center">
          <BrandMark size="md" showWordmark={!isEn} name={isEn ? "POS Setup" : "Poernama"} />
        </div>
        <h1 className="mt-9 text-center text-[1.625rem] font-semibold tracking-[-0.022em]">{t("Siapkan kasir", "Set up POS")}</h1>
        <p className="ink-soft mx-auto mt-1.5 max-w-[19rem] text-center text-[15px] leading-relaxed">
          {t(
            "Sekali saja di perangkat ini. Setelah itu kasir langsung terbuka di alamat ini.",
            "One-time setup on this tablet. After this, the POS opens directly at this address."
          )}
        </p>

        <div className="glass-card mt-6 select-text px-6 pb-6 pt-5">
          <div className="mb-3 flex justify-end">
            <div className="segmented grid grid-cols-2 gap-[2px]" role="group" aria-label={t("Bahasa", "Language")}>
              <button type="button" onClick={() => setLang("id")} aria-pressed={!isEn} className="segmented-item px-2.5 py-1 text-xs">
                ID
              </button>
              <button type="button" onClick={() => setLang("en")} aria-pressed={isEn} className="segmented-item px-2.5 py-1 text-xs">
                EN
              </button>
            </div>
          </div>
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nomor HP pemilik", "Owner phone number")}</span>
            <input
              className="field tabular-nums"
              inputMode="tel"
              autoComplete="off"
              placeholder="0812 3456 7890"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              autoFocus
            />
          </label>
          <label className="mt-4 block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("PIN pemilik", "Owner PIN")}</span>
            <input
              className="field py-3 text-center text-2xl font-semibold tabular-nums tracking-[0.45em]"
              inputMode="numeric"
              type="password"
              autoComplete="off"
              maxLength={12}
              placeholder="••••"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
              onKeyDown={(e) => e.key === "Enter" && void pair()}
            />
          </label>
          <button onClick={() => void pair()} disabled={busy || !ready} className="btn-accent mt-5 w-full py-3.5">
            {busy ? t("Memeriksa…", "Checking…") : t("Jadikan perangkat ini kasir", "Pair this device as POS")}
          </button>
          {!busy && (
            <FormHint
              missing={missingText(
                t("Isi", "Enter"),
                [phone.replace(/\D/g, "").length < 8 && t("nomor HP", "phone number"), pin.length < 4 && t("PIN (4 angka)", "4-digit PIN")],
                lang
              )}
            />
          )}
          {error && (
            <p role="alert" className="notice notice-bad mt-4">
              {error}
            </p>
          )}
        </div>

        <p className="ink-faint mx-auto mt-5 max-w-[19rem] text-center text-[13px] leading-relaxed">
          {t(
            "Staf tidak perlu tahu PIN ini. Setelah disiapkan, mereka masuk dengan nama dan PIN masing-masing.",
            "Staff do not need this PIN. Once paired, they sign in with their own name and PIN."
          )}
        </p>
      </div>
    </main>
  );
}
