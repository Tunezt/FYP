"use client";

import { disableDemo } from "@/lib/demo";
import { FormHint, missingText } from "@/components/FormHint";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, ApiError, OWNER_TOKEN_KEY } from "@/lib/api";
import { BrandMark, CopyField } from "@/components/ui";
import { IconCamera, IconChat, IconCheck, IconNote, IconPlus } from "@/components/icons";
import { initials } from "@/lib/format";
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
    <p
      className="notice notice-bad"
    >
      {children}
    </p>
  );
}

export default function RegisterPage() {
  const { lang, isEn, setLang, t } = useLang();
  const businessTypes = isEn ? BUSINESS_TYPES_EN : BUSINESS_TYPES_ID;
  const router = useRouter();
  const [regToken, setRegToken] = useState<string | null | "missing">(null);
  const [step, setStep] = useState<Step>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Step 1 — business profile
  const [businessName, setBusinessName] = useState("");
  const [businessType, setBusinessType] = useState("cafe");
  const [ownerName, setOwnerName] = useState("");
  const [ownerPin, setOwnerPin] = useState("");
  const [language, setLanguage] = useState<string>(lang);

  // Step 2 — staff + kiosk
  const [staffName, setStaffName] = useState("");
  const [staffPin, setStaffPin] = useState("");
  const [staffList, setStaffList] = useState<string[]>([]);
  const [pairing, setPairing] = useState<string | null>(null);

  useEffect(() => {
    setRegToken(sessionStorage.getItem("wp_registration_token") ?? "missing");
  }, []);

  useEffect(() => {
    document.title = isEn ? "Register" : "Daftar · Poernama";
    setLanguage((prev) => (normalizeLang(prev) === lang ? prev : lang));
  }, [isEn, lang]);

  if (regToken === null) return null;

  if (regToken === "missing" && step === 1) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4">
        <div className="glass-card max-w-md animate-scale-in px-8 py-10 text-center">
          <span className="flex justify-center">
            <BrandMark size="md" showWordmark={!isEn} name={isEn ? "Cafe Hub" : "Poernama"} />
          </span>
          <h1 className="mt-5 text-xl font-semibold tracking-[-0.015em]">{t("Daftar ke Poernama", "Register your business")}</h1>
          {/* Sign-up by WhatsApp code waits on Meta's business verification;
              until then a café is registered by Poernama, as the login page
              says. This screen only says the same, and points back there. */}
          <p className="ink-soft mx-auto mt-2 max-w-xs text-sm leading-relaxed">
            {t(
              "Akun usaha baru dibuat oleh tim Poernama. Hubungi Poernama untuk didaftarkan, lalu masuk dengan nomor HP dan PIN pemilik.",
              "New business accounts are set up by our onboarding team. Contact your administrator to register, then sign in with your owner phone number and PIN."
            )}
          </p>
          <Link href="/login" className="btn-accent mt-6 inline-flex px-6 py-3">
            {t("Ke halaman masuk", "Go to sign in")}
          </Link>
        </div>
      </main>
    );
  }

  async function createBusiness() {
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
      setError(e instanceof ApiError ? e.detail : t("Pendaftaran gagal — coba lagi ya.", "Registration failed — please try again."));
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
      setError(e instanceof ApiError ? e.detail : t("Gagal menambah staf — coba lagi ya.", "Could not add staff — please try again."));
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
      setError(e instanceof ApiError ? e.detail : t("Tautan kasir belum bisa dibuat — coba lagi ya.", "Could not create POS link — please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center px-4 py-10">
      {/* Progress */}
      <div className="mb-8 flex items-center justify-center gap-2">
        {[1, 2, 3].map((s) => (
          <span
            key={s}
            className={`h-2 rounded-full transition-all duration-300 ${
              s === step
                ? "w-8 bg-[color:var(--accent-fill)]"
                : s < step
                  ? "w-2 bg-[color:var(--accent-fill)]"
                  : "w-2 bg-[color:var(--hairline)]"
            }`}
          />
        ))}
      </div>

      {step === 1 && (
        <div className="glass-card animate-fade-up px-6 py-7 sm:px-8">
          <h1 className="text-xl font-semibold tracking-[-0.015em]">{t("Cerita dikit soal usahamu", "Tell us about your business")}</h1>
          <p className="mt-1 flex items-center gap-1.5 text-sm text-[color:var(--good)]">
            <IconCheck className="h-4 w-4" /> {t("Nomor WhatsApp sudah terverifikasi", "WhatsApp number verified")}
          </p>

          <div className="mt-5 space-y-4">
            <label className="block">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama usaha", "Business name")}</span>
              <input
                className="field"
                value={businessName}
                onChange={(e) => setBusinessName(e.target.value)}
                placeholder={t("cth. Poernama", "e.g. Sunbrew Cafe")} aria-required="true"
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
                    className="choice-chip px-4 py-2 text-sm"
                  >
                    {bt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama kamu", "Your name")}</span>
                <input
                  className="field"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  placeholder={t("cth. Ibu Diah", "e.g. Maya")} aria-required="true"
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                  {t("PIN kasir kamu (4 angka)", "Your POS PIN (4 digits)")}
                </span>
                <input
                  className="field tabular-nums"
                  inputMode="numeric"
                  maxLength={4}
                  value={ownerPin}
                  onChange={(e) => setOwnerPin(e.target.value.replace(/\D/g, ""))}
                  placeholder="••••" aria-required="true"
                />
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
                    className="choice-chip px-4 py-2 text-sm"
                  >
                    {l.label}
                  </button>
                ))}
              </div>
              <p className="ink-faint mt-1.5 text-xs">
                {t("Campur-campur juga dimengerti kok.", "Mixed languages are understood too.")}
              </p>
            </div>

            {error && <ErrorNote>{error}</ErrorNote>}

            <button
              onClick={createBusiness}
              disabled={busy || !businessName.trim() || !ownerName.trim() || ownerPin.length !== 4}
              className="btn-accent w-full py-3.5"
            >
              {busy ? t("Menyiapkan…", "Setting up…") : t("Buat usaha", "Create business")}
            </button>
            <FormHint
              missing={missingText(
                t("Isi", "Enter"),
                [
                  !businessName.trim() && t("nama usaha", "business name"),
                  !ownerName.trim() && t("nama pemilik", "owner name"),
                  ownerPin.length !== 4 && t("PIN 4 angka", "4-digit PIN"),
                ],
                lang
              )}
            />
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="glass-card animate-fade-up px-6 py-7 sm:px-8">
          <h1 className="text-xl font-semibold tracking-[-0.015em]">{t("Siapa yang jaga kasir?", "Who runs the counter?")}</h1>
          <p className="ink-soft mt-1 text-sm">
            {t(
              "Staf masuk ke layar kasir pakai nama + PIN — tanpa akun, tanpa email.",
              "Staff sign into the POS with their name and PIN — no accounts or emails needed."
            )}
          </p>

          <div className="mt-5 space-y-4">
            {staffList.length > 0 && (
              <ul className="flex flex-wrap gap-2">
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
            <div className="flex gap-2">
              <input
                className="field flex-1"
                placeholder={t("Nama staf", "Staff name")}
                value={staffName}
                onChange={(e) => setStaffName(e.target.value)}
              />
              <input
                className="field w-24 text-center tabular-nums"
                placeholder="PIN"
                aria-label={t("PIN staf (4 angka)", "Staff PIN (4 digits)")}
                inputMode="numeric"
                maxLength={4}
                value={staffPin}
                onChange={(e) => setStaffPin(e.target.value.replace(/\D/g, ""))}
              />
              <button
                onClick={addStaff}
                disabled={busy || !staffName.trim() || staffPin.length !== 4}
                className="btn-quiet px-3.5"
                aria-label={t("Tambah staf", "Add staff")}
              >
                <IconPlus className="h-5 w-5" />
              </button>
            </div>

            <div className="hairline-b" />

            <div>
              <p className="text-sm font-semibold">{t("Layar kasir", "POS terminal")}</p>
              <p className="ink-soft mb-2 mt-0.5 text-xs">
                {t(
                  "Buka tautan ini sekali di tablet/HP kasir — selanjutnya otomatis.",
                  "Open this link once on the cashier tablet or phone — it stays paired after that."
                )}
              </p>
              {pairing ? (
                <CopyField value={pairing} />
              ) : (
                <button onClick={makePairing} disabled={busy} className="btn-quiet px-4 py-2.5 text-sm">
                  {t("Buat tautan kasir", "Generate POS link")}
                </button>
              )}
            </div>

            {error && <ErrorNote>{error}</ErrorNote>}

            <div className="flex gap-3">
              <button onClick={() => setStep(3)} className="btn-accent flex-1 py-3.5">
                {t("Lanjut", "Continue")}
              </button>
            </div>
            <p className="ink-faint text-center text-xs">{t("Bisa ditambah kapan saja di Pengaturan.", "You can add more anytime in Settings.")}</p>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="glass-card animate-fade-up px-6 py-7 text-center sm:px-8">
          <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl text-[color:var(--accent)]" style={{ background: "var(--accent-soft)" }}>
            <IconChat className="h-7 w-7" />
          </span>
          <h1 className="mt-4 text-xl font-semibold tracking-[-0.015em]">
            {t("Terakhir: isi stok lewat WhatsApp", "Last step: add stock via WhatsApp")}
          </h1>
          <p className="ink-soft mx-auto mt-2 max-w-sm text-sm leading-relaxed">
            {t(
              "Mulai sekarang semuanya lewat chat. Kirim ke nomor WhatsApp usaha:",
              "From here on, everything works via chat. Send to your business WhatsApp number:"
            )}
          </p>
          <ul className="surface-inset mx-auto mt-5 max-w-sm divide-y divide-[color:var(--hairline)] rounded-2xl text-left text-sm">
            <li className="flex items-start gap-3 px-4 py-3">
              <IconCamera className="ink-soft mt-0.5 h-[18px] w-[18px] shrink-0" />
              <span>
                <span className="font-medium">{t("Foto buku stok", "Stock-sheet photo")}</span>
                <span className="ink-soft">{t(" — dibaca otomatis, kamu tinggal konfirmasi", " — read automatically, just confirm")}</span>
              </span>
            </li>
            <li className="flex items-start gap-3 px-4 py-3">
              <IconNote className="ink-soft mt-0.5 h-[18px] w-[18px] shrink-0" />
              <span>
                <span className="font-medium">{t("File Excel", "Excel file")}</span>
                <span className="ink-soft">{t(" — template bisa diunduh di Pengaturan", " — download the template in Settings")}</span>
              </span>
            </li>
            <li className="flex items-start gap-3 px-4 py-3">
              <IconChat className="ink-soft mt-0.5 h-[18px] w-[18px] shrink-0" />
              <span>
                <span className="font-medium">{t("Atau tanya apa saja", "Or ask anything")}</span>
                <span className="ink-soft">{t(' — "stok arabica berapa?"', ' — "how much arabica left?"')}</span>
              </span>
            </li>
          </ul>
          <button onClick={() => router.replace("/overview")} className="btn-accent mt-6 w-full py-3.5">
            {t("Buka dashboard", "Open dashboard")}
          </button>
        </div>
      )}
    </main>
  );
}
