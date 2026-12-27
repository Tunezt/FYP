"use client";

import { BrandMark, Landscape } from "@/components/ui";
import { MoonSpinner, shake, travel, travelArrived } from "@/components/motion";
import { FormHint, missingText } from "@/components/FormHint";
import { serverBroke } from "@/components/SaveError";
import { OperatorLine } from "@/components/LegalPage";
import { IconAlert, IconClock, IconEye, IconEyeOff, IconPlugOff } from "@/components/icons";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ApiError, loginWithOwnerPin, OWNER_TOKEN_KEY } from "@/lib/api";
import { demoAllowed, disableDemo, enableDemo } from "@/lib/demo";
import { useSteadyTaps } from "@/components/taps";
import { translateApiError, useLang } from "@/lib/i18n";

// Owner login is phone + owner PIN only. The WhatsApp code needs a Meta
// Authentication template, which Meta gates behind business verification
// (docs/whatsapp-templates.md); `/auth/request-otp` still exists for when it does.
export default function LoginPage() {
  const { lang, isEn, setLang, syncLang, t } = useLang();
  const router = useRouter();
  const [showDemo, setShowDemo] = useState(false);
  const [expired, setExpired] = useState(false);
  const [phone, setPhone] = useState("");
  const [pin, setPin] = useState("");
  const [showPin, setShowPin] = useState(false);
  const [busy, setBusy] = useState(false);
  // What the server said is kept as it said it, and worded when it is shown:
  // the language can change while the refusal is still on screen.
  const [error, setError] = useState<{ kind: "auth" | "wait"; said: string } | { kind: "server" | "network" } | null>(null);
  // The server names the wait; until it is over a tap would only be refused again.
  // It belongs to the number that was typed: another number may try at once.
  const [wait, setWait] = useState<{ ms: number; clock: number; page: number; digits: string } | null>(null);
  const [past, setPast] = useState(0);
  useSteadyTaps();

  useEffect(() => {
    if (!wait) return;
    const id = setInterval(() => {
      // The tablet's clock can be put back during the wait, and the page's own
      // stands still while the tablet sleeps: whichever has moved on more is right.
      const gone = Math.max(Date.now() - wait.clock, performance.now() - wait.page);
      setPast(gone);
      if (gone >= wait.ms) {
        setWait(null);
        setError((e) => (e?.kind === "wait" ? null : e));
      }
    }, 250);
    return () => clearInterval(id);
  }, [wait]);

  // A refused PIN shakes its head.
  const pinRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    travelArrived(); // logging out travels back here
    const params = new URLSearchParams(window.location.search);
    if (params.get("expired") === "1") {
      setExpired(true);
    }
    // ?demo=1 jumps straight in; otherwise just reveal the button.
    setShowDemo(demoAllowed());
    if (demoAllowed() && params.get("demo") === "1") {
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

  const digits = phone.replace(/\D/g, "");
  const left = wait && wait.digits === digits ? Math.max(0, Math.ceil((wait.ms - past) / 1000)) : 0;
  const ready = digits.length >= 8 && pin.length >= 4 && left === 0;

  async function loginWithPin() {
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    setExpired(false);
    try {
      const res = await loginWithOwnerPin(phone, pin);
      if (res.token) {
        disableDemo();   // till-17: a real login ends the demo, or every save is silently faked
        syncLang(res.business?.language_preference);
        localStorage.setItem(OWNER_TOKEN_KEY, res.token);
        travel(() => router.replace("/overview"));
      }
    } catch (e) {
      if (serverBroke(e)) {
        setError({ kind: "server" });
      } else if (e instanceof ApiError) {
        shake(pinRef.current);
        // Too many tries: the number may be right, it only has to wait.
        setError({ kind: e.status === 429 ? "wait" : "auth", said: e.said });
        const told = e.status === 429 && /tunggu\s+(\d+)\s+(detik|menit)/i.exec(e.said);
        if (told) {
          setPast(0);
          setWait({ ms: Number(told[1]) * (told[2].toLowerCase() === "menit" ? 60_000 : 1000), clock: Date.now(), page: performance.now(), digits });
        }
      } else {
        setError({ kind: "network" });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-8">
      <Landscape />
      <div className="pair-in grid w-full max-w-[26rem] gap-4 lg:max-w-[60rem] lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:gap-[var(--g)]">
        {/* The sign. On a phone it is the wordmark above the form; from a
            laptop up it gets its own pane of glass, the way it hangs in the
            café. */}
        <h1 className="sr-only">{t("Masuk ke Poernama", "Sign in")}</h1>
        <div className="flex justify-center pb-2 pt-4 lg:hidden">
          <BrandMark size="lg" showWordmark={!isEn} lit name={isEn ? "Cafe Hub" : "Poernama"} className="travel-sign" />
        </div>
        {/* One centred composition: the sign hangs in the middle of the pane
            and the line of copy sits under it on the same axis. */}
        <section className="rail-pane !rounded-3xl hidden min-h-[30rem] flex-col items-center px-9 pb-10 pt-9 text-center lg:flex">
          <div className="flex w-full flex-1 items-center justify-center">
            <BrandMark size="lg" lit showWordmark={!isEn} name={isEn ? "Cafe Hub" : "Poernama"} className="travel-sign !w-[17rem] translate-x-[3px]" />
          </div>
          <div className="mb-7 h-px w-10 bg-[color:var(--border)]" aria-hidden />
          <p className="display-voice max-w-[19rem] text-[1.375rem] font-medium leading-[1.3] tracking-[-0.01em] [text-wrap:balance]">
            {t(
              "Kasir, stok dan pembukuan Poernama, di satu tempat.",
              "POS, inventory, and bookkeeping in one place."
            )}
          </p>
        </section>

        <div className="glass-card flex flex-col justify-center px-6 pb-6 pt-6 sm:px-8 sm:py-9">
          <div className="mb-5 flex items-center justify-between gap-2">
            <h2 className="page-title !text-[1.625rem] lg:!text-[1.75rem]">{t("Masuk", "Sign in")}</h2>
            <div className="segmented ml-auto grid grid-cols-2 gap-[2px]" role="group" aria-label={t("Bahasa", "Language")}>
              <button
                type="button"
                onClick={() => setLang("id")}
                aria-pressed={!isEn}
                className="segmented-item lang-pick"
              >
                ID
              </button>
              <button
                type="button"
                onClick={() => setLang("en")}
                aria-pressed={isEn}
                className="segmented-item lang-pick"
              >
                EN
              </button>
            </div>
          </div>

          {expired && !error && (
            <div className="notice mb-4 flex items-start gap-2.5 bg-[color:var(--fill)] text-[color:var(--ink)]" role="status">
              <IconClock className="mt-0.5 h-[18px] w-[18px] shrink-0" />
              <p className="text-[13px] leading-snug">
                {t(
                  "Sesi kamu sudah berakhir — silakan masuk lagi untuk melanjutkan.",
                  "Your session expired — please sign in again to continue."
                )}
              </p>
            </div>
          )}

          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nomor HP pemilik", "Owner phone number")}</span>
            <input
              className="field tabular-nums"
              inputMode="tel"
              autoComplete="tel"
              placeholder="0812 3456 7890"
              value={phone}
              aria-invalid={error?.kind === "auth" ? true : undefined}
              onChange={(e) => {
                setPhone(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => e.key === "Enter" && ready && !busy && void loginWithPin()}
              autoFocus
            />
          </label>
          <div ref={pinRef} className="mt-4 block">
            <label htmlFor="owner-pin" className="ink-soft mb-1.5 block text-[13px] font-medium">
              {t("PIN pemilik", "Owner PIN")}
            </label>
            <div className="relative">
              <input
                id="owner-pin"
                className="field py-3 pl-12 pr-12 text-center text-2xl font-semibold tabular-nums tracking-[0.45em]"
                inputMode="numeric"
                type={showPin ? "text" : "password"}
                autoComplete="current-password"
                maxLength={12}
                placeholder="••••"
                value={pin}
                aria-invalid={error?.kind === "auth" ? true : undefined}
                onChange={(e) => {
                  setPin(e.target.value.replace(/\D/g, ""));
                  if (error) setError(null);
                }}
                onKeyDown={(e) => e.key === "Enter" && ready && !busy && void loginWithPin()}
              />
              <button
                type="button"
                onClick={() => setShowPin((v) => !v)}
                aria-label={showPin ? t("Sembunyikan PIN", "Hide PIN") : t("Tampilkan PIN", "Show PIN")}
                aria-pressed={showPin}
                className="icon-btn absolute right-2 top-1/2 h-10 w-10 -translate-y-1/2"
              >
                {showPin ? <IconEyeOff className="h-[18px] w-[18px]" /> : <IconEye className="h-[18px] w-[18px]" />}
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={loginWithPin}
            disabled={busy || !ready}
            className="btn-accent mt-5 w-full py-3.5"
          >
            {busy ? (
              <>
                <MoonSpinner /> {t("Memeriksa…", "Checking…")}
              </>
            ) : left > 0 ? (
              <span className="tabular-nums">
                {t("Tunggu", "Wait")} {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
              </span>
            ) : (
              t("Masuk", "Sign in")
            )}
          </button>
          {/* The refusal takes the place of the help text, in room kept for it
              from the start, so nothing on the card moves when it arrives. */}
          <div className="min-h-[6rem] max-[374px]:min-h-[7rem]">
            {error === null && (
              <p className="ink-faint mt-3 text-center text-[13px] leading-snug [text-wrap:balance]">
                {t(
                  "PIN yang sama seperti di layar kasir. Salah beberapa kali, harus tunggu sebentar.",
                  "Same PIN used on the POS terminal. Multiple wrong attempts trigger a short cooldown."
                )}
              </p>
            )}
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
              <div className={`notice ${error.kind === "wait" ? "notice-warn" : "notice-bad"} mt-4 flex items-start gap-2.5`} role="alert" aria-live="assertive">
                {error.kind === "network" ? (
                  <IconPlugOff className="mt-0.5 h-[18px] w-[18px] shrink-0" />
                ) : (
                  <IconAlert className="mt-0.5 h-[18px] w-[18px] shrink-0" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="leading-snug">
                    {error.kind === "auth" || error.kind === "wait"
                      ? translateApiError(error.said, lang)
                      : error.kind === "server"
                        ? t("Server lagi bermasalah. Coba lagi sebentar.", "The server is having trouble. Try again in a moment.")
                        : t(
                            "Tidak bisa terhubung ke server. Periksa koneksi internet kamu, lalu coba lagi.",
                            "Could not reach the server. Check your internet connection and try again."
                          )}
                  </p>
                  {error.kind === "auth" && (
                    <p className="mt-1 text-xs font-normal opacity-90">
                      {t(
                        "Pastikan nomor HP pemilik benar dan gunakan PIN 4 angka yang dipakai di kasir.",
                        "Check your owner phone number and use the same 4-digit PIN as the POS till."
                      )}
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>

          {showDemo && (
            <div className="hairline-t mt-5 pt-5">
              <button type="button" onClick={startDemo} className="btn-quiet w-full py-3 text-sm">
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

          <p className="ink-faint mt-6 text-center text-[13px] leading-relaxed [text-wrap:balance]">
            <span className="inline-block">{t("Belum punya akun?", "Need an account?")}</span>{" "}
            <span className="inline-block">
              {t("Hubungi Poernama untuk didaftarkan.", "Contact your administrator to get registered.")}
            </span>
          </p>
          <nav
            aria-label={t("Informasi legal", "Legal links")}
            className="ink-faint mt-2.5 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs"
          >
            <Link href="/privasi" className="underline-offset-4 hover:text-[color:var(--ink)] hover:underline">
              {t("Kebijakan privasi", "Privacy policy")}
            </Link>
            <span aria-hidden>·</span>
            <Link href="/hapus-data" className="underline-offset-4 hover:text-[color:var(--ink)] hover:underline">
              {t("Penghapusan data", "Data deletion")}
            </Link>
          </nav>
          <OperatorLine className="mt-2" en={isEn} />
        </div>
      </div>
    </main>
  );
}
