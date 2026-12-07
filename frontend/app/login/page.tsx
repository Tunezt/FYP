"use client";

import { BrandMark } from "@/components/ui";
import { GlassLight, MoonSpinner, shake, travel, travelArrived } from "@/components/motion";
import { FormHint, missingText } from "@/components/FormHint";
import { OperatorLine } from "@/components/LegalPage";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiError, OWNER_TOKEN_KEY } from "@/lib/api";
import { demoAllowed, disableDemo, enableDemo } from "@/lib/demo";
import { useLang } from "@/lib/i18n";

// Owner login is phone + owner PIN only. The WhatsApp code needs a Meta
// Authentication template, which Meta gates behind business verification
// (docs/whatsapp-templates.md); `/auth/request-otp` still exists for when it does.
export default function LoginPage() {
  const { lang, isEn, setLang, syncLang, t } = useLang();
  const router = useRouter();
  const [showDemo, setShowDemo] = useState(false);
  const [phone, setPhone] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A refused PIN shakes its head.
  const pinRef = useRef<HTMLLabelElement>(null);

  useEffect(() => {
    travelArrived(); // logging out travels back here
    // ?demo=1 jumps straight in; otherwise just reveal the button.
    setShowDemo(demoAllowed());
    if (demoAllowed() && new URLSearchParams(window.location.search).get("demo") === "1") {
      enableDemo();
      router.replace("/overview");
    }
  }, [router]);

  useEffect(() => {
    document.title = isEn ? "Sign in" : "Masuk · Poernama";
  }, [isEn]);

  function startDemo() {
    enableDemo();
    travel(() => router.replace("/overview"));
  }

  const ready = phone.replace(/\D/g, "").length >= 8 && pin.length >= 4;

  async function loginWithPin() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ registered: boolean; token: string | null; business?: { language_preference?: string | null } }>(
        "/auth/login-pin",
        {
          body: { phone, pin },
        }
      );
      if (res.token) {
        disableDemo();   // till-17: a real login ends the demo, or every save is silently faked
        syncLang(res.business?.language_preference);
        localStorage.setItem(OWNER_TOKEN_KEY, res.token);
        travel(() => router.replace("/overview"));
      }
    } catch (e) {
      shake(pinRef.current);
      if (e instanceof ApiError) {
        setError(e.detail);
      } else {
        setError(
          t(
            "Tidak bisa terhubung ke server. Pastikan backend berjalan di http://localhost:8000.",
            "Could not connect to the server. Make sure the backend is running at http://localhost:8000."
          )
        );
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-8">
      <GlassLight />
      <div className="pair-in grid w-full max-w-[26rem] gap-4 lg:max-w-[60rem] lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:gap-5">
        {/* The sign. On a phone it is the wordmark above the form; from a
            laptop up it gets its own ink pane, lit, the way it hangs in the
            café. */}
        <h1 className="sr-only">{t("Masuk ke Poernama", "Sign in")}</h1>
        <div className="flex justify-center pb-2 pt-4 lg:hidden">
          <BrandMark size="lg" showWordmark={!isEn} name={isEn ? "Cafe Hub" : "Poernama"} className="travel-sign" />
        </div>
        {/* One centred composition: the sign hangs in the middle of the pane
            with its light pooled on the wall behind it, and the line of copy
            sits under it on the same axis. */}
        <section className="ink-card ink-card-lit hidden min-h-[30rem] flex-col items-center px-9 pb-10 pt-9 text-center lg:flex">
          <div className="flex w-full flex-1 items-center justify-center">
            <BrandMark size="lg" lit showWordmark={!isEn} name={isEn ? "Cafe Hub" : "Poernama"} className="travel-sign !w-[17rem] translate-x-[3px]" />
          </div>
          <div className="shell-divider mb-7 h-px w-10" aria-hidden />
          <p className="display-voice max-w-[19rem] text-[1.375rem] font-normal leading-[1.3] tracking-[-0.01em] [text-wrap:balance]">
            {t(
              "Kasir, stok dan pembukuan Poernama, di satu tempat.",
              "POS, inventory, and bookkeeping in one place."
            )}
          </p>
        </section>

        <div className="glass-card flex flex-col justify-center px-6 pb-6 pt-6 sm:px-8 sm:py-9">
          <div className="mb-6 flex items-center justify-between gap-2">
            <h2 className="page-title hidden !text-[1.75rem] lg:block">{t("Masuk", "Sign in")}</h2>
            <div className="segmented ml-auto grid grid-cols-2 gap-[2px]" role="group" aria-label={t("Bahasa", "Language")}>
              <button
                type="button"
                onClick={() => setLang("id")}
                aria-pressed={!isEn}
                className="segmented-item px-2.5 py-1 text-xs"
              >
                ID
              </button>
              <button
                type="button"
                onClick={() => setLang("en")}
                aria-pressed={isEn}
                className="segmented-item px-2.5 py-1 text-xs"
              >
                EN
              </button>
            </div>
          </div>
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nomor HP pemilik", "Owner phone number")}</span>
            <input
              className="field tabular-nums"
              inputMode="tel"
              autoComplete="username"
              placeholder="0812 3456 7890"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              autoFocus
            />
          </label>
          <label ref={pinRef} className="mt-4 block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("PIN pemilik", "Owner PIN")}</span>
            <input
              className="field py-3 text-center text-2xl font-semibold tabular-nums tracking-[0.45em]"
              inputMode="numeric"
              type="password"
              autoComplete="current-password"
              maxLength={12}
              placeholder="••••"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
              onKeyDown={(e) => e.key === "Enter" && ready && !busy && loginWithPin()}
            />
          </label>
          {error === null && (
            <p className="ink-faint mt-2 text-xs">
              {t(
                "PIN yang sama seperti di layar kasir. Salah beberapa kali, harus tunggu sebentar.",
                "Same PIN used on the POS terminal. Multiple wrong attempts trigger a short cooldown."
              )}
            </p>
          )}
          <button
            onClick={loginWithPin}
            disabled={busy || !ready}
            className="btn-accent mt-5 w-full py-3.5"
          >
            {busy ? (
              <>
                <MoonSpinner /> {t("Memeriksa…", "Checking…")}
              </>
            ) : (
              t("Masuk", "Sign in")
            )}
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

          {error && <p className="notice notice-bad mt-4">{error}</p>}

          {showDemo && (
            <div className="hairline-t mt-5 pt-5">
              <button onClick={startDemo} className="btn-quiet w-full py-3 text-sm">
                {t("Lihat mode demo (tanpa database)", "Open demo mode (no database)")}
              </button>
              <p className="ink-faint mt-2 text-center text-xs leading-relaxed">
                {t(
                  "Menampilkan dashboard dengan data contoh — untuk melihat tampilan saat database belum terhubung.",
                  "Shows the dashboard with sample data — useful for previewing without a connected database."
                )}
              </p>
            </div>
          )}

          <p className="ink-faint mt-6 text-center text-[13px] leading-relaxed">
            {t(
              "Belum punya akun? Hubungi Poernama untuk didaftarkan.",
              "Need an account? Contact your administrator to get registered."
            )}
          </p>
          <OperatorLine className="mt-2" />
        </div>
      </div>
    </main>
  );
}
