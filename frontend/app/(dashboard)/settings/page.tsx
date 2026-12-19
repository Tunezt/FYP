"use client";

import { Wordmark } from "@/components/Wordmark";
import { useState } from "react";
import QRCode from "qrcode";
import { Select } from "@/components/Select";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { ApiError } from "@/lib/api";
import { normalizeLang, translateApiError, useLang, type Lang } from "@/lib/i18n";
import { ORDER_TYPE_LABEL, orderTypeLabel, type Business, type LoyaltySettings, type OrderType, type PricingSettings, type StaffMember } from "@/lib/types";
import { CopyField, MoneyInput, Plate, Sheet, Skeleton } from "@/components/ui";
import { SectionIndex, useHashLanding } from "@/components/SectionIndex";
import { settingsIndexFor } from "@/lib/settings-sections";
import { HelpTip } from "@/components/HelpTip";
import { PinLockouts } from "@/components/PinLockouts";
import { PrinterTokens } from "@/components/PrinterTokens";
import { FormHint, missingText } from "@/components/FormHint";
import { IconCheck, IconDownload, IconPlus, IconUpload } from "@/components/icons";
import { initials } from "@/lib/format";

const ROLE_LABEL: Record<string, string> = {
  owner: "pemilik",
  manager: "manajer — bisa setujui batal, refund & diskon",
  staff: "staf kasir",
};
const ROLE_LABEL_EN: Record<string, string> = {
  owner: "owner",
  manager: "manager — can approve voids, refunds & discounts",
  staff: "cashier staff",
};

type PricingForm = {
  tax_percent: string;
  tax_inclusive: boolean;
  service_percent: string;
  service_before_tax: boolean;
  rounding_unit: string;
  rounding_mode: "nearest" | "up" | "down";
  discount_requires_pin: boolean;
  service_types: OrderType[]; // M11-T3: which order types carry the service charge
  delivery_fee: string;
  tax_label: string; // till-5a: what the tax is called on the receipt
};

const pct = (fraction: string | undefined) => {
  const n = Number(fraction ?? 0) * 100;
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "0";
};

function toForm(p: PricingSettings | null | undefined, lang: Lang = "id"): PricingForm {
  return {
    tax_percent: pct(p?.tax_rate),
    tax_inclusive: p?.tax_inclusive ?? true,
    service_percent: pct(p?.service_charge_rate),
    service_before_tax: p?.service_before_tax ?? true,
    rounding_unit: String(Math.round(Number(p?.rounding_unit ?? 0))),
    rounding_mode: p?.rounding_mode ?? "nearest",
    discount_requires_pin: p?.discount_requires_pin ?? true,
    service_types: p?.service_applies_to ?? ["dine_in", "takeaway", "delivery", "pickup"],
    delivery_fee: String(Math.round(Number(p?.delivery_fee ?? 0))),
    tax_label: p?.tax_label ?? (lang === "en" ? "Tax" : "Pajak"),
  };
}

type LoyaltyForm = { is_active: boolean; rupiah_per_point: string; point_value: string; min_redeem_points: string };

function toLoyaltyForm(l: LoyaltySettings | null | undefined): LoyaltyForm {
  return {
    is_active: l?.is_active ?? false,
    rupiah_per_point: String(Math.round(Number(l?.rupiah_per_point ?? 1000))),
    point_value: String(Math.round(Number(l?.point_value ?? 100))),
    min_redeem_points: String(l?.min_redeem_points ?? 0),
  };
}

export default function SettingsPage() {
  useHashLanding();
  const { lang, isEn, setLang, t } = useLang();
  const locale = isEn ? "en-US" : "id-ID";
  const roleLabel = isEn ? ROLE_LABEL_EN : ROLE_LABEL;
  const business = useOwnerData<Business>("/api/business");
  const staff = useOwnerData<StaffMember[]>("/auth/staff");
  const pricing = useOwnerData<PricingSettings>("/api/pricing-settings");
  const loyalty = useOwnerData<LoyaltySettings>("/api/loyalty-settings");
  const mutate = useOwnerMutation();

  const [profileDraft, setProfileDraft] = useState<{
    name: string;
    business_type: string;
    language_preference: string;
    day_start_hour: number;
    require_shift: boolean;
  } | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [staffSheet, setStaffSheet] = useState(false);
  const [staffDraft, setStaffDraft] = useState<{ name: string; pin: string; role: "staff" | "manager" }>({
    name: "",
    pin: "",
    role: "staff",
  });
  const [staffBusy, setStaffBusy] = useState(false);
  const [staffError, setStaffError] = useState<string | null>(null);
  const [pairing, setPairing] = useState<string | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [lockBusy, setLockBusy] = useState(false);
  const [lockError, setLockError] = useState<string | null>(null);
  // M15-T8: lockout recovery - cut a lost tablet off, reset a forgotten PIN.
  const [confirmRepair, setConfirmRepair] = useState(false);
  const [pinFor, setPinFor] = useState<StaffMember | null>(null);
  const [pinDraft, setPinDraft] = useState("");
  const [pinBusy, setPinBusy] = useState(false);
  // The QR e-menu (M11-T1): one link for every table, rendered as a QR to print.
  const [menuLink, setMenuLink] = useState<string | null>(null);
  const [menuQr, setMenuQr] = useState<string | null>(null);
  const [menuBusy, setMenuBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<{ ok: boolean; message: string } | null>(null);
  // Pricing (M7-T4): the form edits percentages and whole rupiah; the API speaks fractions.
  const [pricingDraft, setPricingDraft] = useState<PricingForm | null>(null);
  const [pricingBusy, setPricingBusy] = useState(false);
  const [pricingError, setPricingError] = useState<string | null>(null);
  // Points programme (M8-T2).
  const [loyaltyDraft, setLoyaltyDraft] = useState<LoyaltyForm | null>(null);
  const [loyaltyBusy, setLoyaltyBusy] = useState(false);
  const [loyaltyError, setLoyaltyError] = useState<string | null>(null);

  async function importCatalog(file: File) {
    setImportBusy(true);
    setImportResult(null);
    try {
      const token = localStorage.getItem("wp_owner_token");
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000"}/api/catalog-import`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) {
        setImportResult({
          ok: false,
          message: typeof data.detail === "string" ? translateApiError(data.detail, lang) : t("Impor gagal.", "Import failed."),
        });
        return;
      }
      setImportResult({
        ok: true,
        message: isEn
          ? `Saved: ${data.items_created} new items, ${data.items_updated} updated, ` +
            `${data.variants} variants, ${data.modifier_groups} option groups (${data.modifiers} options), ` +
            `${data.uoms} units, ${data.conversions} conversions, ${data.recipe_lines} recipe lines.`
          : `Tersimpan: ${data.items_created} barang baru, ${data.items_updated} diperbarui, ` +
            `${data.variants} varian, ${data.modifier_groups} kelompok pilihan (${data.modifiers} pilihan), ` +
            `${data.uoms} satuan, ${data.conversions} konversi, ${data.recipe_lines} baris resep.`,
      });
    } catch {
      setImportResult({ ok: false, message: t("Tidak bisa terhubung ke server.", "Could not connect to the server.") });
    } finally {
      setImportBusy(false);
    }
  }

  const b = business.data;
  const draft = profileDraft ?? {
    name: b?.name ?? "",
    business_type: b?.business_type ?? "cafe",
    language_preference: b?.language_preference ?? "id",
    day_start_hour: b?.day_start_hour ?? 0,
    require_shift: b?.require_shift ?? false,
  };
  const pricingForm: PricingForm = pricingDraft ?? toForm(pricing.data, lang);
  const loyaltyForm: LoyaltyForm = loyaltyDraft ?? toLoyaltyForm(loyalty.data);
  // till-2: each save button says what it is waiting for.
  const percentOk = (v: string) => v.trim() !== "" && Number(v) >= 0 && Number(v) < 100;
  const pricingMissing = !percentOk(pricingForm.tax_percent) || !percentOk(pricingForm.service_percent)
    ? t("Persentase pajak dan service harus 0–99", "Tax and service rates must be 0–99%")
    : !pricingForm.tax_label.trim()
      ? t("Isi nama pajak di struk", "Enter the tax label for receipts")
      : null;
  const loyaltyMissing = !(Number(loyaltyForm.rupiah_per_point) > 0)
    ? t("Isi belanja per 1 poin (lebih dari 0)", "Enter spend per 1 point (greater than 0)")
    : loyaltyForm.point_value === "" || loyaltyForm.min_redeem_points === ""
      ? t("Isi nilai poin dan minimal tukar (boleh 0)", "Enter point value and minimum redeem (0 allowed)")
      : null;
  const profileMissing = !draft.name.trim() ? t("Isi nama usaha", "Enter business name") : null;
  const staffMissing = missingText(
    t("Isi", "Enter"),
    [!staffDraft.name.trim() && t("nama", "name"), staffDraft.pin.length !== 4 && t("PIN 4 angka", "4-digit PIN")],
    lang
  );

  async function saveLoyalty() {
    setLoyaltyBusy(true);
    setLoyaltyError(null);
    try {
      const per = Number(loyaltyForm.rupiah_per_point);
      const value = Number(loyaltyForm.point_value);
      const min = Number(loyaltyForm.min_redeem_points);
      if (!(per > 0) || !(value >= 0) || !(min >= 0)) {
        setLoyaltyError(
          t(
            "Rupiah per poin harus lebih dari nol; nilai poin dan minimal tukar tidak boleh negatif.",
            "Spend per point must be greater than zero; point value and minimum redeem cannot be negative."
          )
        );
        return;
      }
      await mutate(
        "/api/loyalty-settings",
        { is_active: loyaltyForm.is_active, rupiah_per_point: per.toFixed(2), point_value: value.toFixed(2), min_redeem_points: Math.round(min) },
        "PATCH",
      );
      setLoyaltyDraft(null);
      loyalty.reload();
    } catch {
      setLoyaltyError(t("Gagal menyimpan — coba lagi.", "Could not save — please try again."));
    } finally {
      setLoyaltyBusy(false);
    }
  }

  async function savePricing() {
    setPricingBusy(true);
    setPricingError(null);
    try {
      const tax = Number(pricingForm.tax_percent);
      const service = Number(pricingForm.service_percent);
      const unit = Number(pricingForm.rounding_unit);
      if (!(tax >= 0 && tax < 100) || !(service >= 0 && service < 100) || !(unit >= 0)) {
        setPricingError(
          t(
            "Persentase harus 0–99 dan pembulatan tidak boleh negatif.",
            "Percentages must be 0–99 and rounding cannot be negative."
          )
        );
        return;
      }
      await mutate(
        "/api/pricing-settings",
        {
          tax_rate: (tax / 100).toFixed(4),
          tax_inclusive: pricingForm.tax_inclusive,
          service_charge_rate: (service / 100).toFixed(4),
          service_before_tax: pricingForm.service_before_tax,
          rounding_unit: unit.toFixed(2),
          rounding_mode: pricingForm.rounding_mode,
          discount_requires_pin: pricingForm.discount_requires_pin,
          service_applies_to: pricingForm.service_types,
          delivery_fee: Math.max(0, Number(pricingForm.delivery_fee) || 0).toFixed(2),
          tax_label: pricingForm.tax_label.trim(),
        },
        "PATCH",
      );
      setPricingDraft(null);
      pricing.reload();
    } catch {
      setPricingError(t("Gagal menyimpan — coba lagi.", "Could not save — please try again."));
    } finally {
      setPricingBusy(false);
    }
  }

  async function saveProfile() {
    setSavingProfile(true);
    try {
      await mutate("/api/business", draft, "PATCH");
      setLang(normalizeLang(draft.language_preference));
      setProfileDraft(null);
      business.reload();
    } finally {
      setSavingProfile(false);
    }
  }

  async function createStaff() {
    setStaffBusy(true);
    setStaffError(null);
    try {
      await mutate("/auth/staff", { name: staffDraft.name.trim(), pin: staffDraft.pin, role: staffDraft.role });
      setStaffSheet(false);
      setStaffDraft({ name: "", pin: "", role: "staff" });
      staff.reload();
    } catch (e) {
      setStaffError(e instanceof Error ? e.message : t("Gagal menambah staf — coba lagi ya.", "Could not add staff — please try again."));
    } finally {
      setStaffBusy(false);
    }
  }

  async function generateMenuLink() {
    setMenuBusy(true);
    try {
      const res = await mutate<{ menu_path: string }>("/auth/menu-link");
      const url = `${window.location.origin}${res.menu_path}`;
      setMenuLink(url);
      setMenuQr(await QRCode.toDataURL(url, { width: 640, margin: 1, errorCorrectionLevel: "M" }));
    } finally {
      setMenuBusy(false);
    }
  }

  /** kasir-1: the till on one tablet only. Saved at once, like a light switch;
   *  demo mode changes nothing, so the box simply does not move there. */
  async function setTillLock(on: boolean) {
    setLockBusy(true);
    setLockError(null);
    try {
      await mutate("/api/business", { till_device_lock: on }, "PATCH");
      business.reload();
    } catch (e) {
      setLockError(e instanceof ApiError ? e.detail : t("Tidak tersimpan — periksa koneksi lalu coba lagi.", "Not saved — check your connection and try again."));
    } finally {
      setLockBusy(false);
    }
  }

  async function generatePairing() {
    setPairingBusy(true);
    try {
      const res = await mutate<{ pos_path: string }>("/auth/pos-pairing");
      setPairing(`${window.location.origin}${res.pos_path}`);
    } finally {
      setPairingBusy(false);
    }
  }

  /** M15-T8: the tablet is gone. Retires every old link and every open till
   *  session, then hands back the link for the replacement device. */
  async function repairDevices() {
    setPairingBusy(true);
    try {
      const res = await mutate<{ pos_path: string }>("/auth/pos-pairing/reset");
      setPairing(`${window.location.origin}${res.pos_path}`);
      setConfirmRepair(false);
    } finally {
      setPairingBusy(false);
    }
  }

  async function resetPin() {
    if (!pinFor) return;
    setPinBusy(true);
    try {
      await mutate(`/auth/staff/${pinFor.id}/pin`, { pin: pinDraft });
      setPinFor(null);
      setPinDraft("");
    } finally {
      setPinBusy(false);
    }
  }

  return (
    <div className="animate-fade-up">
      <h1 className="page-title mb-5 xl:mb-7">{t("Pengaturan", "Settings")}</h1>
      {/* Sticky to the page itself, so it stays under the thumb all the way down. */}
      <div className="index-chips sticky top-0 z-20 -mx-4 px-4 py-2.5 md:-mx-6 md:px-6 xl:hidden">
        <SectionIndex entries={settingsIndexFor(lang)} />
      </div>
      <div className="settings-flow mt-4 min-w-0 max-w-4xl xl:mt-0">

      {/* Business profile */}
      <section id="profil">
        <h2 className="mb-2 section-title">{t("Profil usaha", "Business profile")}</h2>
        {business.loading && !business.data ? (
          <Skeleton className="h-40" />
        ) : (
          <Plate className="space-y-4 px-5 py-5 sm:px-6">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama usaha", "Business name")}</span>
                <input
                  className="field"
                  value={draft.name}
                  onChange={(e) => setProfileDraft({ ...draft, name: e.target.value })}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Jenis usaha", "Business type")}</span>
                <input
                  className="field"
                  value={draft.business_type}
                  onChange={(e) => setProfileDraft({ ...draft, business_type: e.target.value })}
                  placeholder={t("cafe / warung / toko", "cafe / restaurant / shop")}
                />
              </label>
            </div>
            <div>
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                {t("Bahasa aplikasi & asisten WhatsApp", "App & WhatsApp assistant language")}
              </span>
              <div className="segmented grid w-full max-w-sm grid-cols-2 gap-[3px]" role="group" aria-label={t("Bahasa", "Language")}>
                {[
                  { value: "id", label: "Bahasa Indonesia" },
                  { value: "en", label: "English" },
                ].map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setProfileDraft({ ...draft, language_preference: opt.value })}
                    aria-pressed={normalizeLang(draft.language_preference) === opt.value}
                    className="segmented-item min-h-[2.5rem] px-3 text-[13px]"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <p className="ink-faint mt-1 text-xs">
                {t(
                  "Berlaku untuk dashboard, layar kasir, menu QR, struk, dan balasan WhatsApp usaha ini.",
                  "Applies to the dashboard, POS terminal, QR menu, receipts, and WhatsApp replies for this business."
                )}
              </p>
            </div>
            <label className="block">
              <span className="ink-soft mb-1.5 flex items-center gap-2 text-xs font-medium">
                {t("Hari usaha dimulai jam", "Business day starts at")}
                <HelpTip title={t("Kalau tutup lewat tengah malam", "If you close past midnight")}>
                  {t(
                    "Kalau warung tutup jam 23.30 dan struk terakhir baru selesai jam 00.15, penjualan itu masuk hitungan besok — padahal itu hasil semalam. Setel jam mulai hari ke 04.00 dan semua laporan (hari ini, shift, laporan malam) menghitung dari jam 04.00 sampai jam 04.00 keesokan harinya. Pilih 00.00 kalau tutup sebelum tengah malam.",
                    "If you close at 23:30 and the last bill settles at 00:15, that sale would count toward tomorrow instead of last night. Set the day start to 04:00 so all reports (today, shifts, nightly summary) count from 04:00 to 04:00 the next morning. Pick 00:00 if you close before midnight."
                  )}
                </HelpTip>
              </span>
              <Select
                variant="field"
                allowEmpty={false}
                ariaLabel={t("Hari usaha dimulai jam", "Business day starts at")}
                options={Array.from({ length: 24 }, (_, h) => ({
                  value: String(h),
                  label: isEn
                    ? `${String(h).padStart(2, "0")}:00${h === 0 ? " (calendar day)" : ""}`
                    : `${String(h).padStart(2, "0")}.00${h === 0 ? " (hari kalender)" : ""}`,
                }))}
                value={String(draft.day_start_hour)}
                onChange={(value) => setProfileDraft({ ...draft, day_start_hour: Number(value) })}
              />
            </label>
            <label className="flex items-start gap-3 pt-1">
              <input
                type="checkbox"
                className="mt-1"
                checked={draft.require_shift}
                onChange={(e) => setProfileDraft({ ...draft, require_shift: e.target.checked })}
              />
              <span>
                <span className="block text-sm font-medium">
                  {t("Wajib buka shift sebelum menjual", "Require open shift before selling")}
                </span>
                <span className="ink-faint block text-xs">
                  {t(
                    "Kasir menghitung modal awal di laci dulu; sebelum itu layar kasir tidak bisa menerima pembayaran. Jadi setiap rupiah di laci masuk hitungan shift.",
                    "Cashiers count the opening float first; until then the POS cannot accept payments, ensuring every rupiah in the drawer is accounted for."
                  )}
                </span>
              </span>
            </label>
            <div className="hairline-t ink-soft flex flex-wrap gap-x-6 gap-y-1 pt-3 text-xs tabular-nums">
              <span>WhatsApp: +{b?.owner_phone}</span>
              <span>{t("Zona waktu", "Timezone")}: {b?.timezone}</span>
            </div>
            {profileDraft && (
              <div>
                <button onClick={saveProfile} disabled={savingProfile || !!profileMissing} className="btn-accent px-5 py-2.5 text-sm">
                  {savingProfile ? t("Menyimpan…", "Saving…") : t("Simpan perubahan", "Save changes")}
                </button>
                <FormHint className="!text-left" missing={profileMissing} />
              </div>
            )}
          </Plate>
        )}
      </section>


      {/* wa-gw-4: more numbers that get the owner's assistant on WhatsApp */}
      <div id="whatsapp">
        <AssistantNumbers
          business={b}
          ownerName={(staff.data ?? []).find((s) => s.role === "owner")?.name}
          loading={business.loading}
          onSaved={business.reload}
        />
      </div>

      {/* Pricing (M7-T4): tax, service charge, rounding, discount gate */}
      <section id="pajak">
        <h2 className="mb-2 flex items-center gap-2 section-title">
          {t("Pajak, service & pembulatan", "Tax, service & rounding")}
          <HelpTip title={t("Cara struk dihitung", "How bills are calculated")}>
            {t(
              "Pajak bisa sudah termasuk di harga menu (harga yang tertulis = yang dibayar) atau ditambahkan di struk. Service charge bisa ikut kena pajak atau tidak. Pembulatan berlaku pada total akhir. Semua berlaku untuk transaksi berikutnya — yang sudah tercatat tidak berubah.",
              "Tax can be included in menu prices (listed price = price paid) or added on top. Service charge can be taxed or untaxed. Rounding applies to the final total. Changes affect future transactions only — past records stay untouched."
            )}
          </HelpTip>
        </h2>
        {pricing.loading && !pricing.data ? (
          <Skeleton className="h-56" />
        ) : (
          <Plate className="space-y-4 px-6 py-5">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Pajak (%)", "Tax (%)")}</span>
                <input
                  className="field"
                  inputMode="decimal"
                  value={pricingForm.tax_percent}
                  onChange={(e) => setPricingDraft({ ...pricingForm, tax_percent: e.target.value })}
                  placeholder="0"
                />
                {Number(pricingForm.tax_percent || 0) === 0 && (
                  <span className="mt-1 block text-xs" style={{ color: "var(--warn)" }}>
                    {t(
                      "Belum diisi — struk belum mencantumkan pajak. Isi tarif yang sudah dipastikan ke Bapenda, mis. 10.",
                      "Not set — receipts will not show tax. Enter your local F&B tax rate, e.g. 10."
                    )}
                  </span>
                )}
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">Service charge (%)</span>
                <input
                  className="field"
                  inputMode="decimal"
                  value={pricingForm.service_percent}
                  onChange={(e) => setPricingDraft({ ...pricingForm, service_percent: e.target.value })}
                  placeholder="0"
                />
              </label>
            </div>
            <label className="block sm:w-1/2">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama pajak di struk", "Tax label on receipt")}</span>
              <input
                className="field"
                maxLength={20}
                value={pricingForm.tax_label}
                onChange={(e) => setPricingDraft({ ...pricingForm, tax_label: e.target.value })}
                placeholder={isEn ? "Tax" : "PB1"}
              />
              <span className="ink-faint mt-1 block text-xs">
                {t(
                  'Pajak restoran adalah pajak daerah — namanya kini PBJT, dulu Pajak Restoran / PB1 — maksimal 10%, bukan PPN. Tarifnya ditetapkan per kabupaten/kota; tanyakan ke Bapenda. Di struk tertulis mis. "PB1 10%" di bawah Subtotal, lalu Total sudah termasuk pajak.',
                  'Restaurant tax is a regional tax (PBJT / PB1, up to 10%). Shown on receipts as e.g. "Tax 10%" below Subtotal, with Total including tax.'
                )}
              </span>
            </label>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={pricingForm.tax_inclusive}
                onChange={(e) => setPricingDraft({ ...pricingForm, tax_inclusive: e.target.checked })}
              />
              <span>
                <span className="block text-sm font-medium">{t("Harga menu sudah termasuk pajak", "Menu prices include tax")}</span>
                <span className="ink-faint block text-xs">
                  {t(
                    "Dicentang: pelanggan bayar sesuai harga menu, pajak dipisahkan di pembukuan. Tidak dicentang: pajak ditambahkan di struk.",
                    "Checked: customers pay the menu price and tax is split out in the ledger. Unchecked: tax is added on top at checkout."
                  )}
                </span>
              </span>
            </label>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={pricingForm.service_before_tax}
                onChange={(e) => setPricingDraft({ ...pricingForm, service_before_tax: e.target.checked })}
              />
              <span>
                <span className="block text-sm font-medium">{t("Service charge ikut kena pajak", "Apply tax to service charge")}</span>
                <span className="ink-faint block text-xs">
                  {t(
                    "Dicentang: pajak dihitung dari harga + service. Tidak dicentang: service dihitung setelah pajak dan tidak dipajaki.",
                    "Checked: tax is calculated on items + service. Unchecked: service is added after tax and is not taxed."
                  )}
                </span>
              </span>
            </label>
            {/* Order type routing (M11-T3) */}
            <div>
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                {t("Service charge berlaku untuk", "Service charge applies to")}
              </span>
              <div className="flex flex-wrap gap-2">
                {(Object.keys(ORDER_TYPE_LABEL) as OrderType[]).map((kind) => {
                  const on = pricingForm.service_types.includes(kind);
                  return (
                    <button
                      key={kind}
                      type="button"
                      onClick={() =>
                        setPricingDraft({
                          ...pricingForm,
                          service_types: on
                            ? pricingForm.service_types.filter((k) => k !== kind)
                            : [...pricingForm.service_types, kind],
                        })
                      }
                      aria-pressed={on}
                      className="choice-chip"
                    >
                      {on && <IconCheck className="h-3.5 w-3.5" />}
                      {orderTypeLabel(kind, lang)}
                    </button>
                  );
                })}
              </div>
              <span className="ink-faint mt-1 block text-xs">
                {t(
                  "Kafe biasanya hanya memungut service charge untuk makan di tempat. Bawa pulang dan antar tidak kena.",
                  "Cafes typically apply service charge to dine-in only, excluding takeaway and delivery."
                )}
              </span>
            </div>
            <label className="block sm:w-1/2">
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">
                {t("Ongkos kirim pesanan antar (Rp)", "Delivery fee (Rp)")}
              </span>
              <MoneyInput
                className="field"
                value={pricingForm.delivery_fee}
                onValue={(v) => setPricingDraft({ ...pricingForm, delivery_fee: v })}
                placeholder="0"
              />
              <span className="ink-faint mt-1 block text-xs">
                {t(
                  "Ditambahkan otomatis ke pesanan antar dan dicatat sebagai pendapatan ongkir.",
                  "Added automatically to delivery orders and recorded as delivery fee revenue."
                )}
              </span>
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Pembulatan total (Rp)", "Total rounding (Rp)")}</span>
                <Select
                  variant="field"
                  allowEmpty={false}
                  ariaLabel={t("Pembulatan total", "Total rounding")}
                  options={[
                    { value: "0", label: t("Tidak dibulatkan", "No rounding") },
                    { value: "50", label: t("Ke Rp 50", "To Rp 50") },
                    { value: "100", label: t("Ke Rp 100", "To Rp 100") },
                    { value: "500", label: t("Ke Rp 500", "To Rp 500") },
                    { value: "1000", label: t("Ke Rp 1.000", "To Rp 1,000") },
                  ]}
                  value={pricingForm.rounding_unit}
                  onChange={(value) => setPricingDraft({ ...pricingForm, rounding_unit: value })}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Arah pembulatan", "Rounding direction")}</span>
                <Select
                  variant="field"
                  allowEmpty={false}
                  ariaLabel={t("Arah pembulatan", "Rounding direction")}
                  options={[
                    { value: "nearest", label: t("Terdekat", "Nearest") },
                    { value: "up", label: t("Selalu ke atas", "Always up") },
                    { value: "down", label: t("Selalu ke bawah", "Always down") },
                  ]}
                  value={pricingForm.rounding_mode}
                  onChange={(value) =>
                    setPricingDraft({ ...pricingForm, rounding_mode: value as PricingForm["rounding_mode"] })
                  }
                />
              </label>
            </div>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={pricingForm.discount_requires_pin}
                onChange={(e) => setPricingDraft({ ...pricingForm, discount_requires_pin: e.target.checked })}
              />
              <span>
                <span className="block text-sm font-medium">
                  {t("Diskon perlu PIN pemilik atau manajer", "Discounts require owner or manager PIN")}
                </span>
                <span className="ink-faint block text-xs">
                  {t(
                    "Kasir harus minta PIN kamu — atau PIN manajer — sebelum memberi diskon per barang atau per struk. Setiap persetujuan tercatat di halaman Keuangan.",
                    "Cashiers must enter your PIN — or a manager's PIN — before applying line or bill discounts. Every approval is logged in Finances."
                  )}
                </span>
              </span>
            </label>
            {pricingError && <p className="notice notice-bad">{pricingError}</p>}
            {pricingDraft && (
              <div>
                <button onClick={savePricing} disabled={pricingBusy || !!pricingMissing} className="btn-accent px-5 py-2.5 text-sm">
                  {pricingBusy ? t("Menyimpan…", "Saving…") : t("Simpan perubahan", "Save changes")}
                </button>
                <FormHint className="!text-left" missing={pricingMissing} />
              </div>
            )}
          </Plate>
        )}
      </section>

      {/* Points programme (M8-T2) */}
      <section id="poin">
        <h2 className="mb-2 flex items-center gap-2 section-title">
          {t("Program poin", "Loyalty points")}
          <HelpTip title={t("Cara poin bekerja", "How points work")}>
            {t(
              'Pelanggan yang dikaitkan di kasir dapat poin dari bagian yang dibayar uang (bukan dari poin). Poin bisa dipakai bayar di kasir senilai "nilai satu poin". Biaya poin masuk pembukuan sebagai beban pemasaran dan liabilitas poin, jadi laporan tetap jujur.',
              'Customers linked at the till earn points on the amount paid in cash/digital (not points). Points can be redeemed at checkout at the "value per point". Point cost posts to marketing expense and point liability so your books stay accurate.'
            )}
          </HelpTip>
        </h2>
        {loyalty.loading && !loyalty.data ? (
          <Skeleton className="h-40" />
        ) : (
          <Plate className="space-y-4 px-6 py-5">
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={loyaltyForm.is_active}
                onChange={(e) => setLoyaltyDraft({ ...loyaltyForm, is_active: e.target.checked })}
              />
              <span>
                <span className="block text-sm font-medium">{t("Aktifkan program poin", "Enable loyalty points")}</span>
                <span className="ink-faint block text-xs">
                  {t("Mati: tidak ada poin baru dan poin tidak bisa dipakai bayar.", "Off: no new points are earned and points cannot be redeemed.")}
                </span>
              </span>
            </label>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Belanja per 1 poin (Rp)", "Spend per 1 point (Rp)")}</span>
                <MoneyInput
                  className="field"
                  value={loyaltyForm.rupiah_per_point}
                  onValue={(v) => setLoyaltyDraft({ ...loyaltyForm, rupiah_per_point: v })}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nilai 1 poin saat dipakai (Rp)", "Value per redeemed point (Rp)")}</span>
                <MoneyInput
                  className="field"
                  value={loyaltyForm.point_value}
                  onValue={(v) => setLoyaltyDraft({ ...loyaltyForm, point_value: v })}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Minimal tukar (poin)", "Minimum redeem (points)")}</span>
                <input
                  className="field"
                  inputMode="numeric"
                  value={loyaltyForm.min_redeem_points}
                  onChange={(e) => setLoyaltyDraft({ ...loyaltyForm, min_redeem_points: e.target.value.replace(/[^0-9]/g, "") })}
                />
              </label>
            </div>
            <p className="ink-faint text-xs">
              {isEn
                ? `Example: spend Rp ${Number(loyaltyForm.rupiah_per_point || 0).toLocaleString(locale)} = 1 point; 100 points = Rp ${(100 * Number(loyaltyForm.point_value || 0)).toLocaleString(locale)} off.`
                : `Contoh: belanja Rp ${Number(loyaltyForm.rupiah_per_point || 0).toLocaleString(locale)} = 1 poin; 100 poin = Rp ${(100 * Number(loyaltyForm.point_value || 0)).toLocaleString(locale)} potongan.`}
            </p>
            {loyaltyError && <p className="notice notice-bad">{loyaltyError}</p>}
            {loyaltyDraft && (
              <div>
                <button onClick={saveLoyalty} disabled={loyaltyBusy || !!loyaltyMissing} className="btn-accent px-5 py-2.5 text-sm">
                  {loyaltyBusy ? t("Menyimpan…", "Saving…") : t("Simpan perubahan", "Save changes")}
                </button>
                <FormHint className="!text-left" missing={loyaltyMissing} />
              </div>
            )}
          </Plate>
        )}
      </section>

      {/* Staff */}
      <section id="staf">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="flex items-center gap-2 section-title">
              {t("Staf kasir", "Cashier staff")}
              <HelpTip title={t("Manajer", "Managers")}>
                {t(
                  "Batal transaksi, refund dan diskon perlu PIN manajer. Kalau kamu tidak selalu di tempat, jadikan satu staf yang kamu percaya sebagai manajer — dia bisa menyetujui ketiganya di kasir, tapi tidak bisa membuka laporan atau pengaturan. Setiap persetujuan tercatat: siapa yang menyetujui, siapa yang minta, dan berapa nilainya.",
                  "Voids, refunds, and discounts need a manager PIN. If you are not always on site, promote a trusted staff member to manager — they can approve those actions at the till without seeing reports or settings. Every approval is logged."
                )}
              </HelpTip>
            </h2>
            {staff.data && (
              <span className="pill-quiet tabular-nums">
                {staff.data.filter((s) => s.is_active).length} {t("aktif", "active")}
              </span>
            )}
          </div>
          <button onClick={() => setStaffSheet(true)} className="btn-quiet px-3.5 py-2 text-sm">
            <IconPlus className="h-4 w-4" /> {t("Tambah staf", "Add staff")}
          </button>
        </div>
        {staff.loading && !staff.data ? (
          <Skeleton className="h-24" />
        ) : (
          <ul className="group-card group-body">
            {(staff.data ?? []).map((member) => (
              <li
                key={member.id}
                className={`list-row flex-wrap ${member.is_active ? "" : "opacity-50"}`}
                style={{ ["--row-inset" as string]: "4.25rem" }}
              >
                <span
                  className="surface-inset ink-soft flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold"
                  style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}
                >
                  {initials(member.name)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-sm font-semibold">
                    <span className="truncate">{member.name}</span>
                    {member.role === "owner" && (
                      <span className="pill-quiet">{t("pemilik", "owner")}</span>
                    )}
                    {member.role === "manager" && member.is_active && (
                      <span className="pill-quiet !bg-[color:var(--accent-soft)] !text-[color:var(--ink)] !font-semibold">
                        {t("manajer", "manager")}
                      </span>
                    )}
                    {!member.is_active && (
                      <span className="pill-quiet">{t("nonaktif", "inactive")}</span>
                    )}
                  </p>
                  <p className="ink-faint text-xs">
                    {roleLabel[member.role] ?? member.role}
                  </p>
                </div>
                {member.role === "owner" && (
                  <button
                    onClick={() => {
                      setPinDraft("");
                      setPinFor(member);
                    }}
                    className="chip-btn shrink-0"
                  >
                    {t("ganti PIN", "change PIN")}
                  </button>
                )}
                {member.role !== "owner" && member.is_active && (
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 max-sm:w-full max-sm:justify-start max-sm:pl-[3.25rem]">
                    <button
                      onClick={async () => {
                        await mutate(
                          `/auth/staff/${member.id}`,
                          { role: member.role === "manager" ? "staff" : "manager" },
                          "PATCH",
                        );
                        staff.reload();
                      }}
                      className="chip-btn"
                    >
                      {member.role === "manager" ? t("cabut manajer", "remove manager") : t("jadikan manajer", "make manager")}
                    </button>
                    <button
                      onClick={() => {
                        setPinDraft("");
                        setPinFor(member);
                      }}
                      className="chip-btn"
                    >
                      {t("ganti PIN", "change PIN")}
                    </button>
                    <button
                      onClick={async () => {
                        await mutate(`/auth/staff/${member.id}/deactivate`);
                        staff.reload();
                      }}
                      className="chip-btn hover:!text-[color:var(--bad)]"
                    >
                      {t("nonaktifkan", "deactivate")}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* M15-T12 — who is being throttled, and the owner's override */}
      <PinLockouts tz={b?.timezone} />

      {/* POS pairing */}
      <section id="kasir">
        <h2 className="mb-2 flex items-center gap-2 section-title">
          {t("Layar kasir (POS)", "POS terminal")}
          <HelpTip title={t("Layar kasir", "POS terminal")}>
            {isEn ? (
              <>
                Open this link once on the cashier tablet browser. After that, the till always lives at{" "}
                <b>/kasir</b> on that tablet (and can be added to the home screen) — staff just pick their name and
                enter their PIN.
              </>
            ) : (
              <>
                Buka tautan ini sekali di browser tablet kasir. Setelah itu kasir selalu ada di alamat
                pendek <b>/kasir</b> di tablet itu (bisa ditambahkan ke layar utama) — staf tinggal pilih
                nama dan masukkan PIN.
              </>
            )}
          </HelpTip>
        </h2>
        <Plate className="space-y-3 px-6 py-5">
          <p className="ink-soft text-sm">
            {isEn ? (
              <>
                On the cashier tablet, open <span className="font-medium text-[color:var(--ink)]">/kasir</span> and enter the owner phone and PIN once. No link needed. If you prefer sending a pairing link, generate one below — it stays valid until revoked and only opens the POS, not this dashboard.
              </>
            ) : (
              <>
                Di tablet kasir, buka alamat <span className="font-medium text-[color:var(--ink)]">/kasir</span> lalu isi nomor HP
                dan PIN pemilik, sekali saja. Tidak perlu tautan. Kalau lebih suka mengirim tautan, buat di bawah: tautan berlaku
                terus (sampai kamu memutuskannya) dan hanya membuka layar kasir — bukan dashboard ini.
              </>
            )}
          </p>
          {pairing ? (
            <div className="space-y-2">
              <CopyField value={pairing} />
              {/* bill-3: the kitchen screen is kept but hidden for now — the kitchen
                  works from printed Dapur slips (owner's decision, 2026-09-18). */}
            </div>
          ) : (
            <button onClick={generatePairing} disabled={pairingBusy} className="btn-accent px-5 py-2.5 text-sm">
              {pairingBusy ? t("Membuat…", "Creating…") : t("Buat tautan kasir", "Generate POS link")}
            </button>
          )}

          {/* kasir-1 — the till on one tablet only. Off until the owner turns it on. */}
          {b && (
            <div className="hairline-t pt-3">
              <label className="flex cursor-pointer items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={!!b.till_device_lock}
                  disabled={lockBusy}
                  onChange={(e) => void setTillLock(e.target.checked)}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{t("Kasir hanya di satu perangkat", "Lock POS to a single device")}</span>
                  <span className="ink-soft mt-0.5 block text-xs leading-relaxed">
                    {b.till_device_lock
                      ? b.till_device_bound_at
                        ? isEn
                          ? `Locked to the tablet that signed in on ${new Date(b.till_device_bound_at).toLocaleString("en-US", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: b.timezone })}. Other devices are blocked even with the link and PIN.`
                          : `Terkunci ke tablet yang masuk pada ${new Date(b.till_device_bound_at).toLocaleString("id-ID", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: b.timezone })}. Perangkat lain ditolak, walaupun tahu tautan dan PIN.`
                        : t(
                            "Aktif. Perangkat pertama yang masuk dengan PIN yang benar menjadi kasir; setelah itu perangkat lain ditolak.",
                            "Enabled. The first device to sign in with a valid PIN becomes the till; other devices will be blocked."
                          )
                      : t(
                          "Kalau dinyalakan, kasir hanya bisa dibuka di satu tablet. Staf yang tahu tautan dan PIN tidak bisa membukanya di HP sendiri.",
                          "When enabled, the POS only opens on one tablet. Staff who know the link and PIN cannot open it on their own phones."
                        )}
                  </span>
                  {b.till_device_lock && (
                    <span className="ink-faint mt-0.5 block text-xs">
                      {t(
                        'Ganti tablet? Pakai "Tablet hilang?" di bawah, lalu buka tautan baru di tablet pengganti.',
                        'Switching tablets? Use "Lost tablet?" below, then open the new link on the replacement tablet.'
                      )}
                    </span>
                  )}
                </span>
              </label>
              {lockError && <p className="mt-2 text-xs text-[color:var(--bad)]" role="alert">{lockError}</p>}
            </div>
          )}

          {/* M15-T8 — the tablet is lost, stolen, or wiped */}
          <div className="hairline-t pt-3">
            {confirmRepair ? (
              <div className="space-y-2">
                <p className="text-sm font-medium">{t("Putuskan semua perangkat?", "Disconnect all devices?")}</p>
                <p className="ink-soft text-xs">
                  {t(
                    "Semua tautan kasir lama berhenti berlaku, dan kasir yang sedang terbuka — termasuk tablet yang masih bagus — langsung keluar. Pakai ini kalau tablet hilang atau dicuri. Setelah itu buka tautan baru di perangkat pengganti, kasir tinggal masuk lagi dengan PIN. Transaksi yang sudah tercatat tidak berubah.",
                    "All old POS links stop working and any active till sessions — including working tablets — are signed out immediately. Use this if a tablet is lost or stolen, then open the new link on the replacement device. Past transactions are unaffected."
                  )}
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={repairDevices}
                    disabled={pairingBusy}
                    className="btn-danger px-4 py-2 text-sm"
                  >
                    {pairingBusy ? t("Memutuskan…", "Disconnecting…") : t("Ya, putuskan semua", "Yes, disconnect all")}
                  </button>
                  <button onClick={() => setConfirmRepair(false)} className="btn-quiet px-4 py-2 text-sm">
                    {t("Batal", "Cancel")}
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={() => setConfirmRepair(true)}
                className="ink-faint text-xs hover:text-[color:var(--bad)]"
              >
                {t("Tablet hilang? Putuskan perangkat lama & buat tautan baru", "Lost tablet? Disconnect old devices & create a new link")}
              </button>
            )}
          </div>
        </Plate>
      </section>

      {/* prt-4: printer device tokens */}
      <div id="printer">
        <PrinterTokens />
      </div>

      {/* till-5a: the café's details printed under its name on every receipt */}
      <div id="struk">
        <ReceiptDetails business={b} loading={business.loading} onSaved={business.reload} />
      </div>

      {/* QR e-menu (M11-T1) */}
      <section id="menu-qr">
        <h2 className="mb-2 flex items-center gap-2 section-title">
          {t("Menu QR untuk meja", "Table QR menu")}
          <HelpTip title={t("Menu QR", "QR menu")}>
            {t(
              "Cetak kode QR ini dan tempel di tiap meja. Tamu memindai, memilih pesanan, lalu mendapat kode singkat untuk dibayar di kasir. Pesanan langsung muncul di layar kasir sebagai antrean — stok dan pembukuan baru bergerak saat kasir menerima pembayaran.",
              "Print this QR code and place it on tables. Guests scan, pick items, and receive a short order code to pay at the counter. Orders queue straight on the POS — stock and books update once paid."
            )}
          </HelpTip>
        </h2>
        <Plate className="space-y-3 px-6 py-5">
          <p className="ink-soft text-sm">
            {t(
              "Satu tautan untuk semua meja, berlaku terus tanpa batas waktu. Tautan ini hanya membuka menu dan mengirim pesanan — tidak bisa melihat stok, harga modal, atau dashboard.",
              "One link for every table, valid indefinitely. It only shows the menu and submits orders — guests cannot see stock, cost prices, or the dashboard."
            )}
          </p>
          {menuLink ? (
            <div className="space-y-3">
              <CopyField value={menuLink} />
              {menuQr && (
                <div className="flex flex-wrap items-center gap-4 pt-1">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={menuQr}
                    alt={t("Kode QR menu", "Menu QR code")}
                    className="h-40 w-40 rounded-2xl bg-white p-2 ring-1 ring-[color:var(--border)]"
                  />
                  <div className="min-w-0 space-y-2">
                    <p className="ink-soft max-w-xs text-xs leading-relaxed">
                      {t(
                        "Cetak dan pasang di meja. Tamu cukup pindai dengan kamera HP untuk melihat menu dan memesan.",
                        "Print and place on tables. Guests scan with their phone camera to browse the menu and order."
                      )}
                    </p>
                    <a href={menuQr} download="menu-qr.png" className="btn-quiet inline-flex px-4 py-2 text-sm">
                      <IconDownload className="h-4 w-4" /> {t("Unduh QR (PNG)", "Download QR (PNG)")}
                    </a>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <button onClick={generateMenuLink} disabled={menuBusy} className="btn-accent px-5 py-2.5 text-sm">
              {menuBusy ? t("Membuat…", "Creating…") : t("Buat tautan menu QR", "Generate QR menu link")}
            </button>
          )}
        </Plate>
      </section>

      {/* Stock template */}
      <section id="template">
        <h2 className="mb-2 section-title">{t("Template stok", "Stock template")}</h2>
        <Plate className="space-y-3 px-5 py-5 sm:px-6">
          <p className="ink-soft max-w-xl text-sm">
            {t(
              "Isi template Excel ini lalu kirim ke asisten WhatsApp untuk mengisi stok awal sekaligus. Bisa juga langsung foto buku stok — nanti dibaca otomatis.",
              "Fill in this Excel template and send it to the WhatsApp assistant to import opening stock in bulk, or snap a photo of your stock sheet for automatic reading."
            )}
          </p>
          <a
            href={`${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000"}/api/stock-template`}
            onClick={(e) => {
              e.preventDefault();
              const token = localStorage.getItem("wp_owner_token");
              void fetch(`${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000"}/api/stock-template`, {
                headers: { Authorization: `Bearer ${token}` },
              })
                .then((r) => r.blob())
                .then((blob) => {
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement("a");
                  link.href = url;
                  link.download = isEn ? "stock-template.xlsx" : "template-stok.xlsx";
                  link.click();
                  URL.revokeObjectURL(url);
                });
            }}
            className="btn-quiet inline-flex px-4 py-2.5 text-sm"
          >
            <IconDownload className="h-4 w-4" /> {t("Unduh template-stok.xlsx", "Download stock-template.xlsx")}
          </a>
        </Plate>
      </section>

      {/* Catalogue import (M4-T6) */}
      <section id="impor">
        <h2 className="mb-2 section-title">{t("Impor katalog", "Catalog import")}</h2>
        <Plate className="space-y-3 px-5 py-5 sm:px-6">
          <p className="ink-soft max-w-xl text-sm">
            {t(
              "Satu berkas Excel untuk barang, ukuran (varian), pilihan tambahan, satuan, konversi, dan resep. Semua baris diperiksa dulu — kalau ada yang salah, tidak ada yang disimpan dan setiap baris bermasalah disebutkan.",
              "One Excel workbook for items, sizes (variants), modifiers, units, conversions, and recipes. Every row is validated first — if anything fails, nothing is saved and each issue is listed."
            )}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button
              onClick={() => {
                const token = localStorage.getItem("wp_owner_token");
                void fetch(`${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000"}/api/catalog-template`, {
                  headers: { Authorization: `Bearer ${token}` },
                })
                  .then((r) => r.blob())
                  .then((blob) => {
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement("a");
                    link.href = url;
                    link.download = isEn ? "catalog-template.xlsx" : "template-katalog.xlsx";
                    link.click();
                    URL.revokeObjectURL(url);
                  });
              }}
              className="btn-quiet px-4 py-2.5 text-sm"
            >
              <IconDownload className="h-4 w-4" /> {t("Unduh template-katalog.xlsx", "Download catalog-template.xlsx")}
            </button>
            <label className="btn-accent cursor-pointer px-4 py-2.5 text-sm focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[color:var(--accent)]">
              {importBusy ? t("Memeriksa…", "Checking…") : (
                <>
                  <IconUpload className="h-4 w-4" /> {t("Impor berkas Excel", "Import Excel file")}
                </>
              )}
              <input
                type="file"
                accept=".xlsx"
                className="sr-only"
                disabled={importBusy}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void importCatalog(file);
                }}
              />
            </label>
          </div>
          {importResult && (
            <p className={`notice mt-1 max-w-xl ${importResult.ok ? "notice-good" : "notice-bad"}`}>
              {importResult.message}
            </p>
          )}
        </Plate>
      </section>

      </div>

      <Sheet open={pinFor !== null} onClose={() => setPinFor(null)} title={t(`Ganti PIN ${pinFor?.name ?? ""}`, `Change PIN for ${pinFor?.name ?? ""}`)}>
        <div className="space-y-3">
          <p className="ink-soft text-sm">
            {t(
              `PIN lama langsung berhenti berlaku. Yang sudah tercatat atas nama ${pinFor?.name} tidak berubah — PIN cuma kunci, bukan identitas.`,
              `The old PIN stops working immediately. Past records under ${pinFor?.name} stay unchanged — a PIN is only a key, not an identity.`
            )}
          </p>
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("PIN baru (4 angka)", "New PIN (4 digits)")}</span>
            <input
              className="field tabular-nums"
              inputMode="numeric"
              maxLength={4}
              value={pinDraft}
              onChange={(e) => setPinDraft(e.target.value.replace(/\D/g, ""))}
              placeholder="••••"
              required
            />
          </label>
          <button
            onClick={resetPin}
            disabled={pinBusy || pinDraft.length !== 4}
            className="btn-accent w-full py-3.5"
          >
            {pinBusy ? t("Menyimpan…", "Saving…") : t("Simpan PIN baru", "Save new PIN")}
          </button>
          <FormHint missing={pinDraft.length !== 4 ? t("PIN baru harus 4 angka", "New PIN must be 4 digits") : null} />
        </div>
      </Sheet>

      <Sheet open={staffSheet} onClose={() => setStaffSheet(false)} title={t("Staf baru", "New staff member")}>
        <div className="space-y-3">
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama", "Name")}</span>
            <input
              className="field"
              value={staffDraft.name}
              onChange={(e) => setStaffDraft({ ...staffDraft, name: e.target.value })}
              placeholder={t("cth. Sari", "e.g. Hannah")}
              required
            />
          </label>
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("PIN kasir (4 angka)", "Cashier PIN (4 digits)")}</span>
            <input
              className="field tabular-nums"
              inputMode="numeric"
              maxLength={4}
              value={staffDraft.pin}
              onChange={(e) => setStaffDraft({ ...staffDraft, pin: e.target.value.replace(/\D/g, "") })}
              placeholder="••••"
              required
            />
          </label>
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Peran", "Role")}</span>
            <Select
              variant="field"
              allowEmpty={false}
              ariaLabel={t("Peran", "Role")}
              options={[
                { value: "staff", label: t("Staf kasir — jual, tutup shift", "Cashier staff — sell, close shifts") },
                { value: "manager", label: t("Manajer — bisa setujui batal, refund & diskon", "Manager — can approve voids, refunds & discounts") },
              ]}
              value={staffDraft.role}
              onChange={(value) => setStaffDraft({ ...staffDraft, role: value as "staff" | "manager" })}
            />
          </label>
          {staffError && (
            <p
              className="notice notice-bad"
            >
              {staffError}
            </p>
          )}
          <button
            onClick={createStaff}
            disabled={staffBusy || !staffDraft.name.trim() || staffDraft.pin.length !== 4}
            className="btn-accent w-full py-3.5"
          >
            {staffBusy ? t("Menyimpan…", "Saving…") : t("Tambah staf", "Add staff")}
          </button>
          <FormHint missing={staffMissing} />
        </div>
      </Sheet>
    </div>
  );
}


const DETAIL_FIELDS_ID: { key: "address" | "contact_phone" | "instagram" | "receipt_footer"; label: string; hint: string; max: number }[] = [
  { key: "address", label: "Alamat", hint: "mis. Jl. Merdeka 12, Bandung", max: 120 },
  { key: "contact_phone", label: "Nomor telepon / WhatsApp", hint: "mis. 0811-2233-4455", max: 40 },
  { key: "instagram", label: "Instagram", hint: "mis. @namakafe", max: 60 },
  // till-12: printed above "Terima kasih!"
  { key: "receipt_footer", label: "Catatan di bawah struk (opsional)", hint: "mis. WiFi: Poernama · sandi: kopienak", max: 200 },
];

const DETAIL_FIELDS_EN: { key: "address" | "contact_phone" | "instagram" | "receipt_footer"; label: string; hint: string; max: number }[] = [
  { key: "address", label: "Address", hint: "e.g. 12 Merdeka Street, Bandung", max: 120 },
  { key: "contact_phone", label: "Phone / WhatsApp number", hint: "e.g. 0811-2233-4455", max: 40 },
  { key: "instagram", label: "Instagram", hint: "e.g. @sunbrewcafe", max: 60 },
  { key: "receipt_footer", label: "Receipt footer note (optional)", hint: "e.g. WiFi: Sunbrew · pass: freshbeans", max: 200 },
];

// wa-gw-4: the WhatsApp assistant answers the owner's number and these, and
// nobody else. Login codes and the nightly report still go to the owner only.
function AssistantNumbers({
  business,
  ownerName,
  loading,
  onSaved,
}: {
  business: Business | null;
  ownerName?: string;
  loading: boolean;
  onSaved: () => void;
}) {
  const { t } = useLang();
  const mutate = useOwnerMutation();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const numbers = business?.extra_owner_numbers ?? [];

  async function add() {
    setBusy("add");
    setError(null);
    try {
      await mutate("/api/business/owner-numbers", { name: name.trim(), phone: phone.trim() });
      setName("");
      setPhone("");
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : t("Gagal menambah nomor — coba lagi ya.", "Could not add number — please try again."));
    } finally {
      setBusy(null);
    }
  }

  async function remove(number: string) {
    setBusy(number);
    setError(null);
    try {
      await mutate(`/api/business/owner-numbers/${number}`, undefined, "DELETE");
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : t("Gagal menghapus nomor — coba lagi ya.", "Could not remove number — please try again."));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section>
      <h2 className="mb-2 flex items-center gap-2 section-title">
        {t("WhatsApp asisten", "WhatsApp assistant")}
        <HelpTip title={t("Siapa yang dijawab asisten", "Who the assistant answers")}>
          {t(
            "Asisten WhatsApp hanya menjawab nomor pemilik dan nomor yang kamu tambahkan di sini. Mereka bisa memakai semua fitur asisten: tanya penjualan, stok, kirim foto nota. Kode masuk dan laporan malam tetap hanya ke nomor pemilik. Nomor lain tidak dibalas sama sekali.",
            "The WhatsApp assistant only answers the owner's number and numbers added here. They can use all assistant features: ask about sales, stock, or send receipt photos. Login codes and nightly summaries still go to the owner only."
          )}
        </HelpTip>
      </h2>
      {loading && !business ? (
        <Skeleton className="h-32" />
      ) : (
        <div className="group-card">
          <ul className="group-body !border-t-0">
            <li className="list-row">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                  <span className="truncate">{ownerName || t("Pemilik", "Owner")}</span>
                  {ownerName && <span className="pill-quiet">{t("Pemilik", "Owner")}</span>}
                </p>
                <p className="ink-faint text-xs tabular-nums">+{business?.owner_phone}</p>
              </div>
              <span className="pill-good shrink-0 gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
                {t("Aktif", "Active")}
              </span>
            </li>
            {numbers.map((n) => (
              <li key={n.phone} className="list-row">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold">{n.name}</p>
                  <p className="ink-faint text-xs tabular-nums">+{n.phone}</p>
                </div>
                <button
                  onClick={() => remove(n.phone)}
                  disabled={busy !== null}
                  className="chip-btn shrink-0 hover:!text-[color:var(--bad)]"
                  aria-label={t(`Hapus nomor ${n.name}`, `Remove number ${n.name}`)}
                >
                  {busy === n.phone ? t("menghapus…", "removing…") : t("hapus", "remove")}
                </button>
              </li>
            ))}
          </ul>
          <form
            className="space-y-3 px-4 py-4 md:px-5"
            style={{ borderTop: "1px solid var(--hairline)" }}
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <div>
              <p className="text-[13px] font-semibold">
                {t("Tambah nomor staf atau manajer", "Add staff or manager number")}
              </p>
              <p className="ink-faint mt-0.5 text-xs">
                {t(
                  "Nomor tambahan bisa ikut bertanya ke asisten. Kode masuk dan laporan malam tetap khusus pemilik.",
                  "Extra numbers can also message the assistant. Login codes and nightly summaries stay owner-only."
                )}
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] sm:items-end">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama", "Name")}</span>
                <input
                  className="field"
                  value={name}
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t("cth. Dewi (Manajer)", "e.g. Hannah (Manager)")}
                />
              </label>
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nomor WhatsApp", "WhatsApp number")}</span>
                <input
                  className="field tabular-nums"
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  value={phone}
                  maxLength={40}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder={t("0812… atau +60 12…", "0812… or +60 12…")}
                />
              </label>
              <button
                type="submit"
                disabled={busy !== null || !name.trim() || !phone.trim()}
                className="btn-quiet px-3.5 py-2.5 text-sm"
              >
                <IconPlus className="h-4 w-4" /> {busy === "add" ? t("Menambah…", "Adding…") : t("Tambah nomor", "Add number")}
              </button>
            </div>
          </form>
          {error && <p className="px-5 pb-4 text-xs text-[color:var(--bad)]" role="alert">{error}</p>}
        </div>
      )}
    </section>
  );
}

/** What is wrong with a receipt detail the owner has typed, or null. Empty is
 *  never an error: an empty detail is simply left off the receipt. */
function detailProblem(key: string, raw: string, lang: Lang): string | null {
  const en = lang === "en";
  const v = raw.trim();
  if (!v) return null;
  if (key === "contact_phone") {
    const digits = v.replace(/\D/g, "").length;
    if (!/^\+?[\d\s().-]+$/.test(v) || digits < 8 || digits > 15) {
      return en
        ? "Invalid phone number — use digits only, e.g. 0811-2233-4455."
        : "Nomor telepon tidak valid — pakai angka saja, mis. 0811-2233-4455.";
    }
  }
  if (key === "instagram" && !/^@?[A-Za-z0-9._]{1,30}$/.test(v)) {
    return en
      ? "Invalid Instagram handle — letters, numbers, dots, or underscores, e.g. @sunbrewcafe."
      : "Instagram tidak valid — huruf, angka, titik atau garis bawah, mis. @namakafe.";
  }
  return null;
}

/** Address, phone and Instagram under the café's name on every receipt
 *  (till-5a). A new café starts with all three empty, the example is a grey
 *  placeholder, and an empty one is left off the receipt. */
function ReceiptDetails({ business, loading, onSaved }: { business: Business | null; loading: boolean; onSaved: () => void }) {
  const { lang, isEn, t } = useLang();
  const detailFields = isEn ? DETAIL_FIELDS_EN : DETAIL_FIELDS_ID;
  const mutate = useOwnerMutation();
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current: Record<string, string> = draft ?? {
    address: business?.address ?? "",
    contact_phone: business?.contact_phone ?? "",
    instagram: business?.instagram ?? "",
    receipt_footer: business?.receipt_footer ?? "",
  };
  // The receipt needs an address and a number; Instagram is a bonus.
  const missing = [
    !current.address.trim() && t("alamat", "address"),
    !current.contact_phone.trim() && t("nomor telepon", "phone number"),
  ].filter(Boolean);
  const problems = detailFields.map((f) => [f.key, detailProblem(f.key, current[f.key], lang)] as const);
  const hasProblem = problems.some(([, p]) => p);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await mutate("/api/business", {
        address: current.address.trim(),
        contact_phone: current.contact_phone.trim(),
        instagram: current.instagram.trim(),
        receipt_footer: current.receipt_footer.trim(),
      }, "PATCH");
      setDraft(null);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Gagal menyimpan — coba lagi.", "Could not save — please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2 className="mb-2 flex items-center gap-2 section-title">
        {t("Data di struk", "Receipt details")}
        <HelpTip title={t("Data di struk", "Receipt details")}>
          {t(
            "Dicetak di bawah nama usaha pada setiap struk pelanggan, dan tampil di struk digital. Kosongkan yang tidak ingin dicetak.",
            "Printed below the business name on every customer receipt and shown on digital receipts. Leave any field blank to omit it."
          )}
        </HelpTip>
      </h2>
      {loading ? (
        <Skeleton className="h-40" />
      ) : (
        <Plate className="space-y-3 px-6 py-5">
          {missing.length > 0 && (
            <p className="surface-inset ink-soft rounded-2xl px-4 py-3 text-sm" role="status">
              {isEn
                ? `Fill in ${missing.join(" and ")} before printing your first receipt — blank fields are omitted.`
                : `Isi ${missing.join(" dan ")} sebelum struk pertama dicetak — yang kosong tidak dicetak.`}
            </p>
          )}
          {/* till-12: the signage lettering at the top of every receipt (Poernama wordmark only) */}
          {business?.name === "Poernama" && (
            <label className="flex items-start gap-3 pb-1">
              <input
                type="checkbox"
                className="mt-1"
                checked={!!business?.receipt_logo}
                disabled={busy}
                onChange={async (e) => {
                  setBusy(true);
                  setError(null);
                  try {
                    await mutate("/api/business", { receipt_logo: e.target.checked }, "PATCH");
                    onSaved();
                  } catch (err) {
                    setError(err instanceof Error ? err.message : t("Gagal menyimpan — coba lagi.", "Could not save — please try again."));
                  } finally {
                    setBusy(false);
                  }
                }}
              />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{t("Cetak logo di atas struk", "Print logo at top of receipt")}</span>
                <span className="ink-faint block text-xs">
                  {t(
                    "Huruf papan nama Poernama, dicetak hitam-putih selebar dua pertiga kertas. Tidak dicentang: nama usaha dalam huruf biasa.",
                    "Prints the Poernama wordmark in black and white across two-thirds of the paper width. Unchecked: prints the business name in plain text."
                  )}
                </span>
                <span className="mt-2 block w-48 rounded-lg bg-white px-3 py-2 text-black ring-1 ring-[color:var(--border)]">
                  <Wordmark className="w-full" title={t("Pratinjau logo struk", "Receipt logo preview")} />
                </span>
              </span>
            </label>
          )}
          {detailFields.map((f) => {
            const problem = problems.find(([k]) => k === f.key)?.[1] ?? null;
            return (
              <label key={f.key} className="block">
                <span className="ink-soft mb-1.5 flex items-center gap-2 text-[13px] font-medium">{f.label}</span>
                <input
                  className="field"
                  maxLength={f.max}
                  value={current[f.key]}
                  placeholder={f.hint}
                  onChange={(e) => setDraft({ ...current, [f.key]: e.target.value })}
                  aria-invalid={problem ? true : undefined}
                  aria-describedby={problem ? `detail-${f.key}-err` : undefined}
                />
                {problem && (
                  <span id={`detail-${f.key}-err`} className="mt-1 block text-xs text-[color:var(--bad)]">
                    {problem}
                  </span>
                )}
              </label>
            );
          })}
          {error && <p className="notice notice-bad">{error}</p>}
          {draft && (
            <button onClick={save} disabled={busy || hasProblem} className="btn-accent px-5 py-2.5 text-sm">
              {busy ? t("Menyimpan…", "Saving…") : t("Simpan data struk", "Save receipt details")}
            </button>
          )}
          <label className="hairline-t flex items-start gap-3 pt-3">
            <input
              type="checkbox"
              className="mt-1"
              checked={(business?.receipt_mode ?? "always") === "ask"}
              disabled={busy}
              onChange={async (e) => {
                setBusy(true);
                setError(null);
                try {
                  await mutate("/api/business", { receipt_mode: e.target.checked ? "ask" : "always" }, "PATCH");
                  onSaved();
                } catch (err) {
                  setError(err instanceof Error ? err.message : t("Gagal menyimpan — coba lagi.", "Could not save — please try again."));
                } finally {
                  setBusy(false);
                }
              }}
            />
            <span>
              <span className="block text-sm font-medium">
                {t("Tanya dulu sebelum mencetak struk pelanggan", "Ask before printing customer receipt")}
              </span>
              <span className="ink-faint block text-xs">
                {t(
                  "Setelah bayar, kasir memilih Kertas, QR, WhatsApp, atau Tidak perlu. Slip dapur dan bar tetap selalu dicetak. Menghemat kertas struk; setiap pilihan tercatat.",
                  "After payment, the cashier chooses Paper, QR, WhatsApp, or None. Kitchen and bar tickets always print. Saves paper and logs every choice."
                )}
              </span>
            </span>
          </label>
        </Plate>
      )}
    </section>
  );
}
