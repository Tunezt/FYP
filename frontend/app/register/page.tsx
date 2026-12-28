"use client";

import { disableDemo } from "@/lib/demo";
import { FormHint, missingText } from "@/components/FormHint";
import { serverBroke } from "@/components/SaveError";
import { OperatorLine } from "@/components/LegalPage";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, ApiError, OWNER_TOKEN_KEY } from "@/lib/api";
import { BrandMark, CopyField, Landscape } from "@/components/ui";
import { MoonSpinner } from "@/components/motion";
import { useTitle } from "@/lib/useTitle";
import {
  IconAlert,
  IconCamera,
  IconChat,
  IconCheck,
  IconNote,
  IconPlus,
  IconReceipt,
  IconShop,
  IconUsers,
} from "@/components/icons";
import { initials } from "@/lib/format";
import { useSteadyTaps } from "@/components/taps";
import { normalizeLang, useLang } from "@/lib/i18n";

const BUSINESS_TYPES_ID = [
  { value: "cafe", label: "Kafe" },
  { value: "warung", label: "Warung" },
  { value: "toko", label: "Toko" },
  { value: "lainnya", label: "Lainnya" },
];
const BUSINESS_TYPES_EN = [
  { value: "cafe", label: "Cafe" },
  { value: "warung", label: "Eatery" },
  { value: "toko", label: "Shop" },
  { value: "lainnya", label: "Other" },
];

const LANGUAGES = [
  { value: "id", label: "Bahasa Indonesia" },
  { value: "ms", label: "Bahasa Malaysia" },
  { value: "en", label: "English" },
];

type Step = 1 | 2 | 3;

function ErrorNote({ children }: { children: React.ReactNode }) {
  return (
    <div className="notice notice-bad flex items-start gap-2.5" role="alert" aria-live="assertive">
      <IconAlert className="mt-0.5 h-[18px] w-[18px] shrink-0" />
      <p className="leading-snug">{children}</p>
    </div>
  );
}

export default function RegisterPage() {
  const { lang, isEn, setLang, t } = useLang();
  useSteadyTaps();
  const businessTypes = isEn ? BUSINESS_TYPES_EN : BUSINESS_TYPES_ID;
  const router = useRouter();
  const [regToken, setRegToken] = useState<string | null | "missing">(null);
  const [step, setStep] = useState<Step>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [taken, setTaken] = useState(false); // this number has its café already: signing in is the way on
  const [attemptedStep1, setAttemptedStep1] = useState(false);

  // Step 1 — business profile
  const [businessName, setBusinessName] = useState("");
  const [businessType, setBusinessType] = useState("cafe");
  const [ownerName, setOwnerName] = useState("");
  const [ownerPin, setOwnerPin] = useState("");
  const [language, setLanguage] = useState<string>(lang);

  const bizRef = useRef<HTMLInputElement>(null);
  const ownerRef = useRef<HTMLInputElement>(null);
  const pinRef = useRef<HTMLInputElement>(null);

  // Step 2 — staff + kiosk
  const [staffName, setStaffName] = useState("");
  const [staffPin, setStaffPin] = useState("");
  const [staffList, setStaffList] = useState<string[]>([]);
  const [pairing, setPairing] = useState<string | null>(null);

  useEffect(() => {
    setRegToken(sessionStorage.getItem("wp_registration_token") ?? "missing");
  }, []);

  useTitle(isEn ? "Register · Poernama" : "Daftar · Poernama");
  useEffect(() => {
    setLanguage((prev) => (normalizeLang(prev) === lang ? prev : lang));
  }, [lang]);

  if (regToken === null) return null;

  if (regToken === "missing" && step === 1) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4 py-10">
        <Landscape />
        <div className="w-full max-w-md animate-fade-up">
          <div className="glass-card px-6 py-7 sm:px-8 sm:py-9">
            <div className="flex items-center justify-between gap-3">
              <BrandMark size="sm" name="Poernama" className="!w-[144px]" />
              <div className="segmented grid grid-cols-2 gap-[2px]" role="group" aria-label={t("Bahasa", "Language")}>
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

            <h1 className="page-title mt-6 !text-[1.625rem]">
              {t("Daftar ke Poernama", "Register your business")}
            </h1>
            {/* Sign-up by WhatsApp code waits on Meta's business verification;
                until then a café is registered by Poernama, as the login page
                says. This screen explains what's included and points back there. */}
            <p className="ink-soft mt-2 text-sm leading-relaxed">
              {t(
                "Akun usaha baru disiapkan bersama tim Poernama agar kasir, dapur, dan WhatsApp langsung terhubung. Setelah aktif, masuk pakai nomor HP dan PIN pemilik.",
                "New business accounts are set up with our onboarding team so POS, kitchen, and WhatsApp connect cleanly from day one. Once active, sign in with your owner phone number and PIN."
              )}
            </p>

            <ul className="surface-inset mt-5 divide-y divide-[color:var(--hairline)] rounded-2xl text-left text-sm">
              <li className="flex items-center gap-3 px-4 py-3">
                <IconShop className="ink-soft h-[18px] w-[18px] shrink-0" />
                <span>{t("Kasir tablet & layar dapur siap pakai", "Tablet POS till & kitchen display ready to run")}</span>
              </li>
              <li className="flex items-center gap-3 px-4 py-3">
                <IconReceipt className="ink-soft h-[18px] w-[18px] shrink-0" />
                <span>{t("Menu QR meja & struk digital pelanggan", "Table QR menu & digital customer receipts")}</span>
              </li>
              <li className="flex items-center gap-3 px-4 py-3">
                <IconChat className="ink-soft h-[18px] w-[18px] shrink-0" />
                <span>{t("Asisten WhatsApp untuk stok & laporan harian", "WhatsApp assistant for stock & daily reports")}</span>
              </li>
            </ul>

            <Link href="/login" className="btn-accent mt-6 flex w-full py-3.5 text-center">
              {t("Ke halaman masuk", "Go to sign in")}
            </Link>

            <nav
              aria-label={t("Informasi legal", "Legal links")}
              className="ink-faint mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs"
            >
              <Link href="/privasi" className="link-room underline-offset-4 hover:text-[color:var(--ink)] hover:underline">
                {t("Kebijakan privasi", "Privacy policy")}
              </Link>
              <span aria-hidden>·</span>
              <Link href="/hapus-data" className="link-room underline-offset-4 hover:text-[color:var(--ink)] hover:underline">
                {t("Penghapusan data", "Data deletion")}
              </Link>
            </nav>
            <OperatorLine className="mt-2" en={isEn} />
          </div>
        </div>
      </main>
    );
  }

  const missingBiz = !businessName.trim();
  const missingOwner = !ownerName.trim();
  const missingPin = ownerPin.length !== 4;
  const step1Ready = !missingBiz && !missingOwner && !missingPin;

  const refusal = (e: unknown, offline: string) =>
    serverBroke(e)
      ? t("Server lagi bermasalah. Coba lagi sebentar.", "The server is having trouble. Try again in a moment.")
      : e instanceof ApiError
        ? e.detail
        : offline;

  async function createBusiness() {
    if (busy) return;
    if (!step1Ready) {
      setAttemptedStep1(true);
      if (missingBiz) bizRef.current?.focus();
      else if (missingOwner) ownerRef.current?.focus();
      else if (missingPin) pinRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ token: string }>("/auth/register", {
        body: {
          registration_token: regToken,
          business_name: businessName.trim(),
          business_type: businessType,
          owner_name: ownerName.trim(),
          owner_pin: ownerPin,
          language_preference: language,
        },
      });
      disableDemo();   // till-17: the new café is real from here on
      setLang(normalizeLang(language));
      localStorage.setItem(OWNER_TOKEN_KEY, res.token);
      sessionStorage.removeItem("wp_registration_token");
      setStep(2);
    } catch (e) {
      setTaken(e instanceof ApiError && e.status === 409);
      setError(refusal(e, t("Pendaftaran gagal — periksa koneksi lalu coba lagi.", "Registration failed — check your connection and try again.")));
    } finally {
      setBusy(false);
    }
  }

  async function addStaff() {
    if (!staffName.trim() || staffPin.length !== 4) return;
    setBusy(true);
    setError(null);
    try {
      await api("/auth/staff", {
        token: localStorage.getItem(OWNER_TOKEN_KEY),
        body: { name: staffName.trim(), pin: staffPin },
      });
      setStaffList((list) => [...list, staffName.trim()]);
      setStaffName("");
      setStaffPin("");
    } catch (e) {
      setError(refusal(e, t("Gagal menambah staf — coba lagi ya.", "Could not add staff — please try again.")));
    } finally {
      setBusy(false);
    }
  }

  async function makePairing() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ pos_path: string }>("/auth/pos-pairing", {
        token: localStorage.getItem(OWNER_TOKEN_KEY),
        body: {},
      });
      setPairing(`${window.location.origin}${res.pos_path}`);
    } catch (e) {
      setError(refusal(e, t("Tautan kasir belum bisa dibuat — coba lagi ya.", "Could not create POS link — please try again.")));
    } finally {
      setBusy(false);
    }
  }

  const steps: { id: Step; label: string }[] = [
    { id: 1, label: t("Profil usaha", "Business profile") },
    { id: 2, label: t("Staf & kasir", "Staff & POS") },
    { id: 3, label: t("Isi stok", "Add stock") },
  ];

  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center px-4 py-8 sm:py-10">
      <Landscape />
      <div className="mb-5 flex justify-center">
        <BrandMark size="sm" name="Poernama" className="!w-[144px]" />
      </div>

      {/* Labeled 3-step milestone rail */}
      <ol aria-label={t("Langkah pendaftaran", "Setup steps")} className="mb-6 grid grid-cols-3 gap-2">
        {steps.map((s) => {
          const done = s.id < step;
          const active = s.id === step;
          return (
            <li
              key={s.id}
              aria-current={active ? "step" : undefined}
              className="flex flex-col items-center gap-1.5 text-center"
            >
              <span
                className="flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold tabular-nums transition-colors"
                style={{
                  background: done
                    ? "var(--good-bg)"
                    : active
                      ? "var(--accent-fill)"
                      : "var(--surface)",
                  color: done
                    ? "var(--good)"
                    : active
                      ? "var(--on-accent)"
                      : "var(--ink-faint)",
                  boxShadow: done || active ? "none" : "0 0 0 1px var(--border)",
                }}
              >
                {done ? <IconCheck className="h-3.5 w-3.5" /> : s.id}
              </span>
              <span
                className={`text-xs leading-tight ${
                  active ? "font-semibold text-[color:var(--ink)]" : done ? "font-medium text-[color:var(--good)]" : "ink-faint"
                }`}
              >
                {s.label}
              </span>
            </li>
          );
        })}
      </ol>

      {step === 1 && (
        <div className="glass-card animate-fade-up px-6 py-7 sm:px-8">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="page-title !text-[1.5rem]">{t("Cerita dikit soal usahamu", "Tell us about your business")}</h1>
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold"
              style={{ background: "var(--good-bg)", color: "var(--good)" }}
            >
              <IconCheck className="h-3.5 w-3.5" /> {t("WhatsApp terverifikasi", "WhatsApp verified")}
            </span>
          </div>
          <p className="ink-soft mt-1.5 text-sm">
            {t("Butuh sekitar 2 menit. Semua pengaturan bisa diubah nanti.", "Takes about 2 minutes. Everything can be adjusted later.")}
          </p>

          <div className="mt-5 space-y-4">
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama usaha", "Business name")}</span>
              <input
                ref={bizRef}
                className="field"
                value={businessName}
                onChange={(e) => setBusinessName(e.target.value)}
                placeholder={t("cth. Poernama", "e.g. Sunbrew Cafe")}
                aria-invalid={attemptedStep1 && missingBiz ? true : undefined}
                autoFocus
              />
            </label>

            <div>
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jenis usaha", "Business type")}</span>
              <div className="flex flex-wrap gap-2">
                {businessTypes.map((bt) => (
                  <button
                    key={bt.value}
                    type="button"
                    onClick={() => setBusinessType(bt.value)}
                    aria-pressed={businessType === bt.value}
                    className="choice-chip min-h-[2.5rem] px-4 py-2 text-sm"
                  >
                    {bt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:items-start">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama kamu", "Your name")}</span>
                <input
                  ref={ownerRef}
                  className="field"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  placeholder={t("cth. Ibu Diah", "e.g. Maya")}
                  aria-invalid={attemptedStep1 && missingOwner ? true : undefined}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {t("PIN kasir kamu (4 angka)", "Your POS PIN (4 digits)")}
                </span>
                <input
                  ref={pinRef}
                  className="field tabular-nums tracking-[0.2em]"
                  inputMode="numeric"
                  maxLength={4}
                  value={ownerPin}
                  onChange={(e) => setOwnerPin(e.target.value.replace(/\D/g, ""))}
                  placeholder="••••"
                  aria-invalid={attemptedStep1 && missingPin ? true : undefined}
                />
                <span className="ink-faint mt-1 block text-[13px]">
                  {t("Dipakai untuk masuk dashboard & kasir.", "Used to sign in to dashboard & POS.")}
                </span>
              </label>
            </div>

            <div>
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                {t("Bahasa aplikasi & asisten WhatsApp", "App & WhatsApp assistant language")}
              </span>
              <div className="flex flex-wrap gap-2">
                {LANGUAGES.map((l) => (
                  <button
                    key={l.value}
                    type="button"
                    onClick={() => {
                      setLanguage(l.value);
                      setLang(normalizeLang(l.value));
                    }}
                    aria-pressed={language === l.value}
                    className="choice-chip min-h-[2.5rem] px-4 py-2 text-sm"
                  >
                    {l.label}
                  </button>
                ))}
              </div>
              <p className="ink-faint mt-1.5 text-[13px]">
                {t("Campur-campur juga dimengerti kok.", "Mixed languages are understood too.")}
              </p>
            </div>

            {error && <ErrorNote>{error}</ErrorNote>}
            {error && taken && (
              <Link href="/login" className="btn-quiet flex w-full justify-center py-3.5">
                {t("Ke halaman masuk", "Go to sign in")}
              </Link>
            )}

            <button
              type="button"
              onClick={createBusiness}
              disabled={busy}
              className="btn-accent w-full py-3.5"
            >
              {busy ? (
                <>
                  <MoonSpinner /> {t("Menyiapkan…", "Setting up…")}
                </>
              ) : (
                t("Buat usaha", "Create business")
              )}
            </button>
            <FormHint
              missing={missingText(
                t("Isi", "Enter"),
                [
                  missingBiz && t("nama usaha", "business name"),
                  missingOwner && t("nama pemilik", "owner name"),
                  missingPin && t("PIN 4 angka", "4-digit PIN"),
                ],
                lang
              )}
            />
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="glass-card animate-fade-up px-6 py-7 sm:px-8">
          <h1 className="page-title !text-[1.5rem]">{t("Siapa yang jaga kasir?", "Who runs the counter?")}</h1>
          <p className="ink-soft mt-1.5 text-sm leading-relaxed">
            {t(
              "Staf masuk ke layar kasir pakai nama + PIN — tanpa akun, tanpa email.",
              "Staff sign into the POS with their name and PIN — no accounts or emails needed."
            )}
          </p>

          <div className="mt-5 space-y-5">
            <section>
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="flex items-center gap-2 text-sm font-semibold">
                  <IconUsers className="ink-soft h-4 w-4" />
                  {t("Tambah staf kasir", "Add cashier staff")}
                </p>
                <span className="pill-quiet">
                  {staffList.length > 0
                    ? `${staffList.length} ${t("ditambahkan", "added")}`
                    : t("opsional", "optional")}
                </span>
              </div>

              {staffList.length > 0 && (
                <ul className="mb-3 flex flex-wrap gap-2">
                  {staffList.map((name) => (
                    <li
                      key={name}
                      className="flex items-center gap-2 rounded-full py-1 pl-1 pr-3 text-sm font-medium"
                      style={{ boxShadow: "0 0 0 1px var(--hairline-strong)" }}
                    >
                      <span className="surface-inset ink-soft flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-semibold">
                        {initials(name)}
                      </span>
                      {name} <IconCheck className="h-3.5 w-3.5 text-[color:var(--good)]" />
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex items-end gap-2">
                <label className="block min-w-0 flex-1">
                  <span className="ink-faint mb-1 block text-xs font-medium">{t("Nama staf", "Staff name")}</span>
                  <input
                    className="field"
                    placeholder={t("cth. Rina", "e.g. Alex")}
                    value={staffName}
                    onChange={(e) => setStaffName(e.target.value)}
                  />
                </label>
                <label className="block w-24 shrink-0">
                  <span className="ink-faint mb-1 block text-xs font-medium">{t("PIN (4 angka)", "4-digit PIN")}</span>
                  <input
                    className="field text-center tabular-nums"
                    placeholder="••••"
                    aria-label={t("PIN staf (4 angka)", "Staff PIN (4 digits)")}
                    inputMode="numeric"
                    maxLength={4}
                    value={staffPin}
                    onChange={(e) => setStaffPin(e.target.value.replace(/\D/g, ""))}
                    onKeyDown={(e) => e.key === "Enter" && staffName.trim() && staffPin.length === 4 && void addStaff()}
                  />
                </label>
                <button
                  type="button"
                  onClick={addStaff}
                  disabled={busy || !staffName.trim() || staffPin.length !== 4}
                  className="btn-quiet h-[46px] px-3.5"
                  aria-label={t("Tambah staf", "Add staff")}
                >
                  <IconPlus className="h-5 w-5" />
                </button>
              </div>
            </section>

            <div className="hairline-b" />

            <section className="surface-inset rounded-2xl p-4">
              <div className="flex items-start gap-3">
                <span className="icon-seat h-9 w-9">
                  <IconShop className="h-[18px] w-[18px]" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold">{t("Layar kasir", "POS terminal")}</p>
                  <p className="ink-soft mt-0.5 text-[13px] leading-relaxed">
                    {t(
                      "Buka tautan ini sekali di tablet atau HP kasir — selanjutnya otomatis masuk ke usaha ini.",
                      "Open this link once on the cashier tablet or phone — it stays paired automatically."
                    )}
                  </p>
                </div>
              </div>
              <div className="mt-3">
                {pairing ? (
                  <CopyField value={pairing} />
                ) : (
                  <button type="button" onClick={makePairing} disabled={busy} className="btn-quiet px-4 py-2.5 text-sm">
                    {busy ? (
                      <>
                        <MoonSpinner /> {t("Membuat tautan…", "Generating link…")}
                      </>
                    ) : (
                      t("Buat tautan kasir", "Generate POS link")
                    )}
                  </button>
                )}
              </div>
            </section>

            {error && <ErrorNote>{error}</ErrorNote>}

            <button type="button" onClick={() => setStep(3)} className="btn-accent w-full py-3.5">
              {t("Lanjut", "Continue")}
            </button>
            <p className="ink-faint text-center text-[13px]">{t("Staf & tautan kasir bisa ditambah kapan saja di Pengaturan.", "Staff and POS links can be added anytime in Settings.")}</p>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="glass-card animate-fade-up px-6 py-7 text-center sm:px-8">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <span className="pill-good gap-1 px-3 py-1">
              <IconCheck className="h-3.5 w-3.5" /> {t("Usaha siap", "Business ready")}
            </span>
            <span className="pill-good gap-1 px-3 py-1">
              <IconCheck className="h-3.5 w-3.5" /> {t("Kasir siap", "POS ready")}
            </span>
          </div>

          <span className="mx-auto mt-5 flex h-14 w-14 items-center justify-center rounded-2xl text-[color:var(--accent)]" style={{ background: "var(--accent-soft)" }}>
            <IconChat className="h-7 w-7" />
          </span>
          <h1 className="page-title mx-auto mt-4 !text-[1.5rem]">
            {t("Terakhir: isi stok lewat WhatsApp", "Last step: add stock via WhatsApp")}
          </h1>
          <p className="ink-soft mx-auto mt-2 max-w-sm text-sm leading-relaxed">
            {t(
              "Mulai sekarang semuanya lewat chat. Kirim ke nomor WhatsApp usaha:",
              "From here on, everything works via chat. Send to your business WhatsApp number:"
            )}
          </p>
          <ul className="surface-inset mx-auto mt-5 max-w-sm divide-y divide-[color:var(--hairline)] rounded-2xl text-left text-sm">
            <li className="flex items-start gap-3 px-4 py-3.5">
              <span className="icon-seat h-8 w-8">
                <IconCamera className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{t("Foto buku stok", "Stock-sheet photo")}</span>
                <span className="ink-soft block text-[13px] leading-relaxed">{t("Dibaca otomatis, kamu tinggal konfirmasi.", "Read automatically — just confirm the items.")}</span>
              </span>
            </li>
            <li className="flex items-start gap-3 px-4 py-3.5">
              <span className="icon-seat h-8 w-8">
                <IconNote className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{t("File Excel katalog", "Catalog Excel file")}</span>
                <span className="ink-soft block text-[13px] leading-relaxed">{t("Template bisa diunduh di halaman Pengaturan.", "Download the template anytime in Settings.")}</span>
              </span>
            </li>
            <li className="flex items-start gap-3 px-4 py-3.5">
              <span className="icon-seat h-8 w-8">
                <IconChat className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{t("Atau tanya apa saja", "Or ask anything")}</span>
                <span className="ink-soft block text-[13px] leading-relaxed">{t('Cth. "stok arabica berapa?" atau "omzet hari ini".', 'E.g. "how much arabica left?" or "today\'s sales".')}</span>
              </span>
            </li>
          </ul>
          <button type="button" onClick={() => router.replace("/overview")} className="btn-accent mt-6 w-full py-3.5">
            {t("Buka dashboard", "Open dashboard")}
          </button>
        </div>
      )}
    </main>
  );
}
