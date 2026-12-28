"use client";

import { api, getOwnerToken } from "@/lib/api";
import { changesOnly, useSeen } from "@/lib/changes";
import { Wordmark } from "@/components/Wordmark";
import { useState, useSyncExternalStore } from "react";
import QRCode from "qrcode";
import { Select } from "@/components/Select";
import { OWNER_TOKEN_KEY } from "@/lib/api";
import { setCafeClock } from "@/lib/cafe-clock";
import { useOpening, useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { normalizeLang, translateApiError, useLang, type Lang } from "@/lib/i18n";
import { ORDER_TYPE_LABEL, orderTypeLabel, type Business, type LoyaltySettings, type OrderType, type PricingSettings, type StaffMember } from "@/lib/types";
import { CopyField, ErrorState, MoneyInput, Plate, Sheet, Skeleton } from "@/components/ui";
import { SaveError, usePressSave, useSaveErrorText } from "@/components/SaveError";
import { SectionIndex, useHashLanding } from "@/components/SectionIndex";
import { settingsIndexFor } from "@/lib/settings-sections";
import { HelpTip } from "@/components/HelpTip";
import { PageTitle } from "@/components/motion";
import { PinLockouts } from "@/components/PinLockouts";
import { PrinterTokens } from "@/components/PrinterTokens";
import { sameDraft, useUnsaved } from "@/lib/unsaved";
import { FormHint, missingText } from "@/components/FormHint";
import { DecimalInput } from "@/components/DecimalInput";
import { isUnclear, showDecimal } from "@/lib/decimal";
import { IconCheck, IconDownload, IconPlus, IconUpload } from "@/components/icons";
import { formatRupiah, initials } from "@/lib/format";
import { businessTypeStored, businessTypeWord } from "@/lib/business-type";
import { WhatsAppLink } from "@/components/WhatsAppStatus";

const neverChanges = () => () => {};

const ROLE_LABEL: Record<string, string> = {
  owner: "akses penuh kasir & dashboard",
  manager: "manajer — bisa setujui batal, refund & diskon",
  staff: "staf kasir",
};
const ROLE_LABEL_EN: Record<string, string> = {
  owner: "full POS & dashboard access",
  manager: "manager — can approve voids, refunds & discounts",
  staff: "cashier staff",
};

/** Live preview of a Rp 50,000 dine-in bill under the owner's current tax,
 * service charge, and rounding settings so she never guesses inclusive vs exclusive. */
function sampleBill(form: PricingForm) {
  const base = 50_000;
  const taxRate = Math.max(0, Number(form.tax_percent) || 0) / 100;
  const svcRate = form.service_types.includes("dine_in") ? Math.max(0, Number(form.service_percent) || 0) / 100 : 0;
  let subtotal = base;
  let service = 0;
  let tax = 0;
  if (form.tax_inclusive) {
    if (form.service_before_tax) {
      service = Math.round(base * svcRate);
      const gross = base + service;
      tax = taxRate > 0 ? Math.round(gross - gross / (1 + taxRate)) : 0;
      subtotal = gross - tax - service;
    } else {
      tax = taxRate > 0 ? Math.round(base - base / (1 + taxRate)) : 0;
      subtotal = base - tax;
      service = Math.round(base * svcRate);
    }
  } else {
    service = Math.round(base * svcRate);
    const taxable = form.service_before_tax ? base + service : base;
    tax = Math.round(taxable * taxRate);
  }
  const rawTotal = form.tax_inclusive ? base + service : base + service + tax;
  const unit = Math.max(0, Number(form.rounding_unit) || 0);
  let total = rawTotal;
  if (unit > 0) {
    if (form.rounding_mode === "up") total = Math.ceil(rawTotal / unit) * unit;
    else if (form.rounding_mode === "down") total = Math.floor(rawTotal / unit) * unit;
    else total = Math.round(rawTotal / unit) * unit;
  }
  return { base, subtotal, service, tax, rounding: total - rawTotal, total };
}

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

/** Switching an order type off and on again only moves it in the list. */
const anyOrder = (f: PricingForm) => ({ ...f, service_types: [...f.service_types].sort() });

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
  const [typedType, setTypedType] = useState<string | null>(null); // the kind of business, letter by letter
  const loyalty = useOwnerData<LoyaltySettings>("/api/loyalty-settings");
  const mutate = useOwnerMutation();
  const errorText = useSaveErrorText();
  const now = usePressSave(); // buttons that save the moment they are pressed
  const seenProfile = useSeen();
  const seenPricing = useSeen();
  const seenLoyalty = useSeen();

  const [profileDraft, setProfileDraft] = useState<{
    name: string;
    business_type: string;
    language_preference: string;
    timezone: string;
    day_start_hour: number;
    require_shift: boolean;
  } | null>(null);
  const [staffSheet, setStaffSheet] = useState(false);
  const [staffDraft, setStaffDraft] = useState<{ name: string; pin: string; role: "staff" | "manager" }>({
    name: "",
    pin: "",
    role: "staff",
  });
  const [staffSubmitted, setStaffSubmitted] = useState(false);
  const [staffBusy, setStaffBusy] = useState(false);
  const [staffError, setStaffError] = useState<string | null>(null);
  const [pairing, setPairing] = useState<string | null>(null);
  // M15-T8: lockout recovery - cut a lost tablet off, reset a forgotten PIN.
  const [confirmRepair, setConfirmRepair] = useState(false);
  const [cutOff, setCutOff] = useState(0); // each time the printer tokens on screen die too
  const [pinFor, setPinFor] = useState<StaffMember | null>(null);
  const [offFor, setOffFor] = useState<StaffMember | null>(null); // about to be deactivated
  const [pinDraft, setPinDraft] = useState("");
  const [pinSubmitted, setPinSubmitted] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  // The QR e-menu (M11-T1): one link for every table, rendered as a QR to print.
  const [menuLink, setMenuLink] = useState<string | null>(null);
  const [menuQr, setMenuQr] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<{ tone: "good" | "warn" | "bad"; message: string; problems?: string[] } | null>(null);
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
      const data = await api<Record<string, number> & { warnings?: string[] }>("/api/catalog-import", { file, token: getOwnerToken() });
      const counts = [
        data.items_created, data.items_updated, data.variants, data.modifier_groups,
        data.modifiers, data.uoms, data.conversions, data.recipe_lines,
      ];
      if (!counts.some((n) => n > 0)) {
        setImportResult({
          tone: "warn",
          message: t(
            "Berkasnya kosong, jadi tidak ada yang disimpan. Isi datanya di bawah judul kolom, lalu impor lagi.",
            "The file is empty, so nothing was saved. Fill in the rows under the column titles, then import it again."
          ),
        });
        return;
      }
      const told: string[] = data.warnings ?? [];
      setImportResult({
        tone: told.length ? "warn" : "good",
        problems: told.length ? told : undefined,
        message: isEn
          ? `Saved: ${data.items_created} new items, ${data.items_updated} updated, ` +
            `${data.variants} variants, ${data.modifier_groups} option groups (${data.modifiers} options), ` +
            `${data.uoms} units, ${data.conversions} conversions, ${data.recipe_lines} recipe lines.`
          : `Tersimpan: ${data.items_created} barang baru, ${data.items_updated} diperbarui, ` +
            `${data.variants} varian, ${data.modifier_groups} kelompok pilihan (${data.modifiers} pilihan), ` +
            `${data.uoms} satuan, ${data.conversions} konversi, ${data.recipe_lines} baris resep.`,
      });
    } catch (e) {
      const said = errorText(e, t("Impor gagal.", "Import failed."));
      // "… nothing saved. Sheet A row 2: … | Sheet A row 4: …": the outcome, then every problem.
      const parts = /^(.*?(?:disimpan|saved)\.)\s+(.+)$/s.exec(said);
      setImportResult({ tone: "bad", message: parts?.[1] ?? said, problems: parts?.[2].split(" | ") });
    } finally {
      setImportBusy(false);
    }
  }

  // The whole address, as it is typed on a tablet that has never been there.
  const tillAddress = `${useSyncExternalStore(neverChanges, () => window.location.host, () => "")}/kasir`;

  const b = business.data;
  const storedProfile = {
    name: b?.name ?? "",
    business_type: b?.business_type ?? "cafe",
    language_preference: b?.language_preference ?? "id",
    timezone: b?.timezone ?? "Asia/Jakarta",
    day_start_hour: b?.day_start_hour ?? 0,
    require_shift: b?.require_shift ?? false,
  };
  const storedPricing = toForm(pricing.data, lang);
  const storedLoyalty = toLoyaltyForm(loyalty.data);
  const draft = profileDraft ?? storedProfile;
  const pricingForm: PricingForm = pricingDraft ?? storedPricing;
  const loyaltyForm: LoyaltyForm = loyaltyDraft ?? storedLoyalty;
  // Changed means different from what is stored: typed back to the same is not.
  const profileChanged = !sameDraft(draft, storedProfile);
  const pricingChanged = !sameDraft(anyOrder(pricingForm), anyOrder(storedPricing));
  const loyaltyChanged = !sameDraft(loyaltyForm, storedLoyalty);
  useUnsaved(profileChanged || pricingChanged || loyaltyChanged);
  // till-2: each save button says what it is waiting for.
  const percentOk = (v: string) => v.trim() !== "" && Number(v) >= 0 && Number(v) < 100;
  const pricingMissing = isUnclear(pricingForm.tax_percent) || isUnclear(pricingForm.service_percent)
    ? t("Cek lagi angka yang bertanda merah", "Check the number marked in red")
    : !percentOk(pricingForm.tax_percent) || !percentOk(pricingForm.service_percent)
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

  /** Nothing is downloaded unless the server really sent the workbook. */
  const downloadTemplate = (name: "stock-template" | "catalog-template", filename: string) =>
    now.press(
      name,
      async () => {
        const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000"}/api/${name}`, {
          headers: { Authorization: `Bearer ${localStorage.getItem("wp_owner_token")}` },
        });
        if (!res.ok) throw new Error(`${name}: ${res.status}`);
        const url = URL.createObjectURL(await res.blob());
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
      },
      t("Gagal mengunduh. Coba lagi.", "Could not download. Try again.")
    );

  async function saveLoyalty() {
    setLoyaltyBusy(true);
    setLoyaltyError(null);
    const bodyOf = (f: LoyaltyForm) => ({
      is_active: f.is_active,
      rupiah_per_point: Number(f.rupiah_per_point).toFixed(2),
      point_value: Number(f.point_value).toFixed(2),
      min_redeem_points: Math.round(Number(f.min_redeem_points)),
    });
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
        changesOnly(bodyOf(storedLoyalty), bodyOf(loyaltyForm), seenLoyalty.over(loyalty.data)),
        "PATCH",
      );
      seenLoyalty.forget();
      setLoyaltyDraft(null);
      loyalty.reload();
    } catch (e) {
      seenLoyalty.learn(e);
      setLoyaltyError(errorText(e));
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
      const bodyOf = (f: PricingForm) => ({
        tax_rate: (Number(f.tax_percent) / 100).toFixed(4),
        tax_inclusive: f.tax_inclusive,
        service_charge_rate: (Number(f.service_percent) / 100).toFixed(4),
        service_before_tax: f.service_before_tax,
        rounding_unit: Number(f.rounding_unit).toFixed(2),
        rounding_mode: f.rounding_mode,
        discount_requires_pin: f.discount_requires_pin,
        service_applies_to: f.service_types,
        delivery_fee: Math.max(0, Number(f.delivery_fee) || 0).toFixed(2),
        tax_label: f.tax_label.trim(),
      });
      await mutate(
        "/api/pricing-settings",
        changesOnly(bodyOf(storedPricing), bodyOf(pricingForm), seenPricing.over(pricing.data)),
        "PATCH",
      );
      seenPricing.forget();
      setPricingDraft(null);
      pricing.reload();
    } catch (e) {
      seenPricing.learn(e);
      setPricingError(errorText(e));
    } finally {
      setPricingBusy(false);
    }
  }

  const saveProfile = () =>
    now.press("profile", async () => {
      await mutate("/api/business", changesOnly(storedProfile, draft, seenProfile.over(b)), "PATCH").catch((e) => {
        seenProfile.learn(e);
        throw e;
      });
      seenProfile.forget();
      setLang(normalizeLang(draft.language_preference));
      setCafeClock(draft);
      setProfileDraft(null);
      business.reload();
    });

  const staffForm = useOpening();
  async function createStaff() {
    if (!staffDraft.name.trim() || staffDraft.pin.length !== 4) {
      setStaffSubmitted(true);
      return;
    }
    const still = staffForm.press();
    setStaffBusy(true);
    setStaffError(null);
    try {
      await mutate("/auth/staff", { name: staffDraft.name.trim(), pin: staffDraft.pin, role: staffDraft.role });
      staff.reload();
      if (!still()) return;
      setStaffSubmitted(false);
      setStaffSheet(false);
      setStaffDraft({ name: "", pin: "", role: "staff" });
    } catch (e) {
      if (still()) setStaffError(errorText(e));
    } finally {
      setStaffBusy(false);
    }
  }

  const linkFailed = t("Gagal membuat tautan. Coba lagi.", "Could not create the link. Try again.");

  const generateMenuLink = () =>
    now.press(
      "menu",
      async () => {
        const res = await mutate<{ menu_path: string }>("/auth/menu-link");
        const url = `${window.location.origin}${res.menu_path}`;
        setMenuLink(url);
        setMenuQr(await QRCode.toDataURL(url, { width: 640, margin: 1, errorCorrectionLevel: "M" }));
      },
      linkFailed
    );

  /** kasir-1: the till on one tablet only. Saved at once, like a light switch;
   *  demo mode changes nothing, so the box simply does not move there. */
  const setTillLock = (on: boolean) =>
    now.press("lock", async () => {
      await mutate("/api/business", { till_device_lock: on }, "PATCH");
      business.reload();
    });

  const generatePairing = () =>
    now.press(
      "pairing",
      async () => {
        const res = await mutate<{ pos_path: string }>("/auth/pos-pairing");
        setPairing(`${window.location.origin}${res.pos_path}`);
      },
      linkFailed
    );

  /** M15-T8: the tablet is gone. Retires every old link and every open till
   *  session, then hands back the link for the replacement device. */
  const repairDevices = () =>
    now.press(
      "repair",
      async () => {
        const res = await mutate<{ pos_path: string }>("/auth/pos-pairing/reset");
        setPairing(`${window.location.origin}${res.pos_path}`);
        setConfirmRepair(false);
        setCutOff((n) => n + 1);
        business.reload(); // the till no longer belongs to the old tablet
      },
      t("Gagal memutuskan perangkat. Coba lagi.", "Could not disconnect the devices. Try again.")
    );

  const linkBusy = now.busy === "pairing" || now.busy === "repair";

  const setRole = (m: StaffMember) =>
    now.press(m.id, async () => {
      await mutate(`/auth/staff/${m.id}`, { role: m.role === "manager" ? "staff" : "manager" }, "PATCH");
      staff.reload();
    });

  const deactivate = (m: StaffMember) =>
    now.press("deactivate", async () => {
      await mutate(`/auth/staff/${m.id}/deactivate`);
      setOffFor(null);
      staff.reload();
    });

  const activate = (m: StaffMember) =>
    now.press(m.id, async () => {
      await mutate(`/auth/staff/${m.id}/activate`);
      staff.reload();
    });

  const pinForm = useOpening();
  function openPin(m: StaffMember) {
    pinForm.opened();
    setPinDraft("");
    setPinSubmitted(false);
    setPinError(null);
    setPinFor(m);
  }

  async function resetPin() {
    if (!pinFor) return;
    if (pinDraft.length !== 4) {
      setPinSubmitted(true);
      return;
    }
    const still = pinForm.press();
    setPinBusy(true);
    setPinError(null);
    try {
      // The owner's own new PIN closes every open dashboard; this one goes on with the new session.
      const saved = await mutate<{ token?: string | null }>(`/auth/staff/${pinFor.id}/pin`, { pin: pinDraft });
      if (saved.token) localStorage.setItem(OWNER_TOKEN_KEY, saved.token);
      if (!still()) return;
      setPinSubmitted(false);
      setPinFor(null);
      setPinDraft("");
    } catch (e) {
      if (still()) setPinError(errorText(e));
    } finally {
      setPinBusy(false);
    }
  }

  return (
    <div className="animate-fade-up">
      <header className="page-head mb-3">
        <PageTitle>{t("Pengaturan", "Settings")}</PageTitle>
      </header>
      {/* Sticky to the page itself, so it stays under the thumb all the way down. */}
      <div className="index-chips settings-chips">
        <SectionIndex entries={settingsIndexFor(lang)} />
      </div>
      <div className="settings-flow min-w-0">

      {/* Business profile */}
      <section id="profil">
        <h2 className="mb-2 section-title">{t("Profil usaha", "Business profile")}</h2>
        {business.loading && !business.data ? (
          <Skeleton className="h-[678px] md:h-[542px]" />
        ) : business.error && !business.data ? (
          <Plate>
            <ErrorState onRetry={business.reload} />
          </Plate>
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
                  value={typedType ?? businessTypeWord(draft.business_type, isEn)}
                  onChange={(e) => {
                    setTypedType(e.target.value);
                    setProfileDraft({ ...draft, business_type: businessTypeStored(e.target.value) });
                  }}
                  onBlur={() => setTypedType(null)}
                  placeholder={t("kafe / warung / toko", "cafe / restaurant / shop")}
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
                  "Berlaku untuk dashboard, layar kasir, menu QR, struk, slip dapur dan bar, dan balasan WhatsApp usaha ini.",
                  "Applies to the dashboard, POS terminal, QR menu, receipts, kitchen and bar slips, and WhatsApp replies for this business."
                )}
              </p>
            </div>
            <div>
              <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Zona waktu", "Timezone")}</span>
              <div className="segmented grid w-full max-w-sm grid-cols-3 gap-[3px]" role="group" aria-label={t("Zona waktu", "Timezone")}>
                {[
                  { value: "Asia/Jakarta", label: "WIB" },
                  { value: "Asia/Makassar", label: "WITA" },
                  { value: "Asia/Jayapura", label: "WIT" },
                ].map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setProfileDraft({ ...draft, timezone: opt.value })}
                    aria-pressed={draft.timezone === opt.value}
                    className="segmented-item min-h-[2.5rem] px-3 text-[13px]"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <p className="ink-faint mt-1 text-xs">
                {["Asia/Jakarta", "Asia/Makassar", "Asia/Jayapura"].includes(draft.timezone)
                  ? t("Jam di semua layar, struk, dan laporan ikut zona ini.", "Times on every screen, receipt and report follow this zone.")
                  : `${t("Sekarang", "Now")}: ${draft.timezone}`}
                {draft.timezone !== storedProfile.timezone &&
                  ` ${t(
                    "Setelah disimpan, penjualan sekitar tengah malam, juga di hari-hari lama, bisa pindah ke hari lain.",
                    "After saving, sales around midnight, also on past days, can move to another day."
                  )}`}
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
            <label className="flex min-h-[44px] cursor-pointer items-start gap-3 pt-1">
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
                <span className="ink-faint block text-balance text-xs">
                  {t(
                    "Kasir menghitung modal awal di laci dulu; sebelum itu layar kasir tidak bisa menerima pembayaran. Jadi setiap rupiah di laci masuk hitungan shift.",
                    "Cashiers count the opening float first; until then the POS cannot accept payments, ensuring every rupiah in the drawer is accounted for."
                  )}
                </span>
              </span>
            </label>
            <div className="hairline-t ink-soft flex flex-wrap gap-x-6 gap-y-1 pt-3 text-xs tabular-nums">
              <span>WhatsApp: +{b?.owner_phone}</span>
            </div>
              <div>
                <SaveError text={now.errorOf("profile")} className="mb-3" />
                <button onClick={saveProfile} disabled={!profileChanged || now.busy === "profile" || !!profileMissing} className="btn-accent px-5 py-2.5 text-sm">
                  {now.busy === "profile" ? t("Menyimpan…", "Saving…") : t("Simpan perubahan", "Save changes")}
                </button>
                <FormHint className="!text-left" missing={profileMissing} />
              </div>
          </Plate>
        )}
      </section>


      {/* wa-gw-4: more numbers that get the owner's assistant on WhatsApp */}
      <div id="whatsapp">
        <AssistantNumbers
          business={b}
          ownerName={(staff.data ?? []).find((s) => s.role === "owner")?.name}
          loading={business.loading}
          failed={!!business.error && !b}
          onSaved={business.reload}
        />
      </div>

      {/* Pricing (M7-T4): tax, service charge, rounding, discount gate */}
      <section id="pajak">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="flex items-center gap-2 section-title">
            {t("Pajak, service & pembulatan", "Tax, service & rounding")}
            <HelpTip title={t("Cara struk dihitung", "How bills are calculated")}>
              {t(
                "Pajak bisa sudah termasuk di harga menu (harga yang tertulis = yang dibayar) atau ditambahkan di struk. Service charge bisa ikut kena pajak atau tidak. Pembulatan berlaku pada total akhir. Semua berlaku untuk transaksi berikutnya — yang sudah tercatat tidak berubah.",
                "Tax can be included in menu prices (listed price = price paid) or added on top. Service charge can be taxed or untaxed. Rounding applies to the final total. Changes affect future transactions only — past records stay untouched."
              )}
            </HelpTip>
          </h2>
          {pricing.data && (
            <span className={Number(pricingForm.tax_percent || 0) > 0 ? "pill-good tabular-nums" : "pill-quiet"}>
              {Number(pricingForm.tax_percent || 0) > 0
                ? `${pricingForm.tax_label || t("Pajak", "Tax")} ${showDecimal(pricingForm.tax_percent, "quantity", lang)}% · ${
                    pricingForm.tax_inclusive ? t("termasuk harga", "tax-inclusive") : t("ditambahkan", "added on top")
                  }`
                : t("Tanpa pajak", "No tax")}
            </span>
          )}
        </div>
        {pricing.loading && !pricing.data ? (
          <Skeleton className="h-56" />
        ) : pricing.error && !pricing.data ? (
          <Plate>
            <ErrorState onRetry={pricing.reload} />
          </Plate>
        ) : (
          <Plate className="space-y-4 px-5 py-5 sm:px-6">
            {(() => {
              const preview = sampleBill(pricingForm);
              return (
                <div className="surface-inset rounded-2xl px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="ink-soft font-medium">
                      {t("Simulasi struk makan di tempat", "Sample dine-in bill preview")}
                    </span>
                    <span className="font-semibold tabular-nums text-[color:var(--ink)]">
                      {t("Bayar", "Customer pays")} {formatRupiah(preview.total, lang)}
                    </span>
                  </div>
                  <p className="ink-faint mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                    <span>
                      {t("Menu", "Menu")} {formatRupiah(preview.base, lang)}
                    </span>
                    {preview.service > 0 && (
                      <>
                        <span aria-hidden>·</span>
                        <span>
                          Service {showDecimal(pricingForm.service_percent, "quantity", lang)}% (+{formatRupiah(preview.service, lang)})
                        </span>
                      </>
                    )}
                    {preview.tax > 0 && (
                      <>
                        <span aria-hidden>·</span>
                        <span>
                          {pricingForm.tax_label || t("Pajak", "Tax")} {showDecimal(pricingForm.tax_percent, "quantity", lang)}% (
                          {pricingForm.tax_inclusive
                            ? t(`termasuk ${formatRupiah(preview.tax, lang)}`, `incl. ${formatRupiah(preview.tax, lang)}`)
                            : `+${formatRupiah(preview.tax, lang)}`}
                          )
                        </span>
                      </>
                    )}
                    {preview.rounding !== 0 && (
                      <>
                        <span aria-hidden>·</span>
                        <span>
                          {t("Pembulatan", "Rounding")} {preview.rounding > 0 ? "+" : "−"}
                          {formatRupiah(Math.abs(preview.rounding), lang)}
                        </span>
                      </>
                    )}
                  </p>
                </div>
              );
            })()}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Pajak (%)", "Tax (%)")}</span>
                <DecimalInput
                  className="field"
                  places={2}
                  value={pricingForm.tax_percent}
                  onValue={(v) => setPricingDraft({ ...pricingForm, tax_percent: v })}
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
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama pajak di struk", "Tax label on receipt")}</span>
                <input
                  className="field"
                  maxLength={20}
                  value={pricingForm.tax_label}
                  onChange={(e) => setPricingDraft({ ...pricingForm, tax_label: e.target.value })}
                  placeholder={isEn ? "Tax" : "PB1"}
                />
                <span className="ink-soft mt-1 block text-xs leading-relaxed">
                  {t(
                    'Pajak restoran adalah pajak daerah (PBJT, dulu PB1), maks. 10%, bukan PPN. Tarifnya ditetapkan per kabupaten/kota; tanyakan ke Bapenda. Di struk tampil mis. "PB1 10%" di bawah Subtotal.',
                    'Restaurant tax is a regional tax (PBJT / PB1), up to 10%, not VAT. The rate is set by your city or regency. Printed on receipts as e.g. "Tax 10%" below Subtotal.'
                  )}
                </span>
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="ink-soft mb-1.5 block text-[13px] font-medium">Service charge (%)</span>
                <DecimalInput
                  className="field"
                  places={2}
                  value={pricingForm.service_percent}
                  onValue={(v) => setPricingDraft({ ...pricingForm, service_percent: v })}
                  placeholder="0"
                />
              </label>
              <label className="block">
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
                    "Ditambahkan otomatis ke pesanan antar sebagai pendapatan ongkir.",
                    "Added automatically to delivery orders as delivery fee revenue."
                  )}
                </span>
              </label>
            </div>
            <label className="flex min-h-[44px] cursor-pointer items-start gap-3">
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
            <label className="flex min-h-[44px] cursor-pointer items-start gap-3">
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
            <label className="flex min-h-[44px] cursor-pointer items-start gap-3">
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
              <div>
                <SaveError text={pricingError} className="mb-3" />
                <button onClick={savePricing} disabled={!pricingChanged || pricingBusy || !!pricingMissing} className="btn-accent px-5 py-2.5 text-sm">
                  {pricingBusy ? t("Menyimpan…", "Saving…") : t("Simpan perubahan", "Save changes")}
                </button>
                <FormHint className="!text-left" missing={pricingMissing} />
              </div>
          </Plate>
        )}
      </section>

      {/* Points programme (M8-T2) */}
      <section id="poin">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="flex items-center gap-2 section-title">
            {t("Program poin", "Loyalty points")}
            <HelpTip title={t("Cara poin bekerja", "How points work")}>
              {t(
                'Pelanggan yang dikaitkan di kasir dapat poin dari bagian yang dibayar uang (bukan dari poin). Poin bisa dipakai bayar di kasir senilai "nilai satu poin". Biaya poin masuk pembukuan sebagai beban pemasaran dan liabilitas poin, jadi laporan tetap jujur.',
                'Customers linked at the till earn points on the amount paid in cash/digital (not points). Points can be redeemed at checkout at the "value per point". Point cost posts to marketing expense and point liability so your books stay accurate.'
              )}
            </HelpTip>
          </h2>
          {loyalty.data && (
            <span className={loyaltyForm.is_active ? "pill-good gap-1" : "pill-quiet"}>
              {loyaltyForm.is_active && <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />}
              {loyaltyForm.is_active ? t("Aktif", "Active") : t("Mati", "Off")}
            </span>
          )}
        </div>
        {loyalty.loading && !loyalty.data ? (
          <Skeleton className="h-40" />
        ) : loyalty.error && !loyalty.data ? (
          <Plate>
            <ErrorState onRetry={loyalty.reload} />
          </Plate>
        ) : (
          <Plate className="space-y-4 px-5 py-5 sm:px-6">
            <label className="flex min-h-[44px] cursor-pointer items-start gap-3">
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
                  className="field tabular-nums"
                  inputMode="numeric"
                  value={loyaltyForm.min_redeem_points}
                  onChange={(e) => setLoyaltyDraft({ ...loyaltyForm, min_redeem_points: e.target.value.replace(/[^0-9]/g, "") })}
                />
              </label>
            </div>
            {(() => {
              const per = Number(loyaltyForm.rupiah_per_point || 0);
              const val = Number(loyaltyForm.point_value || 0);
              const cashback = per > 0 ? (val / per) * 100 : null;
              const cashbackStr =
                cashback !== null
                  ? isEn
                    ? cashback.toFixed(cashback >= 10 || Number.isInteger(cashback) ? 0 : 1)
                    : cashback.toFixed(cashback >= 10 || Number.isInteger(cashback) ? 0 : 1).replace(".", ",")
                  : null;
              return (
                <div className="surface-inset flex flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-3 text-xs tabular-nums">
                  <span className="ink-soft">
                    {isEn
                      ? `Spend Rp\u00a0${per.toLocaleString(locale)} → 1 point · 100 points = Rp\u00a0${(100 * val).toLocaleString(locale)} off`
                      : `Belanja Rp\u00a0${per.toLocaleString(locale)} → 1 poin · 100 poin = potongan Rp\u00a0${(100 * val).toLocaleString(locale)}`}
                  </span>
                  {cashbackStr !== null && (
                    <span className={cashback! > 15 ? "pill-warn" : "pill-quiet"}>
                      {t(`efektif ${cashbackStr}% cashback`, `≈ ${cashbackStr}% cashback`)}
                    </span>
                  )}
                </div>
              );
            })()}
              <div>
                <SaveError text={loyaltyError} className="mb-3" />
                <button onClick={saveLoyalty} disabled={!loyaltyChanged || loyaltyBusy || !!loyaltyMissing} className="btn-accent px-5 py-2.5 text-sm">
                  {loyaltyBusy ? t("Menyimpan…", "Saving…") : t("Simpan perubahan", "Save changes")}
                </button>
                <FormHint className="!text-left" missing={loyaltyMissing} />
              </div>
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
          <button
            onClick={() => {
              staffForm.opened();
              setStaffSubmitted(false);
              setStaffError(null);
              setStaffSheet(true);
            }}
            className="btn-quiet h-9 px-3.5 py-0 text-sm"
          >
            <IconPlus className="h-4 w-4" /> {t("Tambah staf", "Add staff")}
          </button>
        </div>
        {staff.loading && !staff.data ? (
          <Skeleton className="h-24" />
        ) : staff.error && !staff.data ? (
          <Plate>
            <ErrorState onRetry={staff.reload} />
          </Plate>
        ) : (
          <ul className="group-card group-body">
            {(staff.data ?? []).map((member) => (
              <li
                key={member.id}
                className="list-row flex-wrap"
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
                    <span className={`truncate ${member.is_active ? "" : "ink-soft"}`}>{member.name}</span>
                    {member.role === "owner" && !["pemilik", "owner"].includes(member.name.trim().toLowerCase()) && (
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
                    onClick={() => openPin(member)}
                    className="chip-btn shrink-0"
                  >
                    {t("ganti PIN", "change PIN")}
                  </button>
                )}
                {member.role !== "owner" && member.is_active && (
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 max-sm:w-full max-sm:justify-start">
                    <button
                      onClick={() => setRole(member)}
                      disabled={now.busy === member.id}
                      className="chip-btn"
                    >
                      {member.role === "manager" ? t("cabut manajer", "remove manager") : t("jadikan manajer", "make manager")}
                    </button>
                    <button
                      onClick={() => openPin(member)}
                      className="chip-btn"
                    >
                      {t("ganti PIN", "change PIN")}
                    </button>
                    <button
                      onClick={() => {
                        now.clear();
                        setOffFor(member);
                      }}
                      className="chip-btn hover:!text-[color:var(--bad)]"
                    >
                      {t("nonaktifkan", "deactivate")}
                    </button>
                  </div>
                )}
                {member.role !== "owner" && !member.is_active && (
                  <button onClick={() => activate(member)} disabled={now.busy === member.id} className="chip-btn shrink-0">
                    {t("aktifkan lagi", "reactivate")}
                  </button>
                )}
                <SaveError text={now.errorOf(member.id)} row />
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* M15-T12 — who is being throttled, and the owner's override */}
      <PinLockouts tz={b?.timezone} />

      {/* POS pairing */}
      <section id="kasir">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="flex items-center gap-2 section-title">
            {t("Layar kasir (POS)", "POS terminal")}
            <HelpTip title={t("Layar kasir", "POS terminal")}>
              {isEn ? (
                <>
                  Open this link once on the cashier tablet browser. After that, the till always lives at{" "}
                  <b>{tillAddress}</b> on that tablet (and can be added to the home screen) — staff just pick their name and
                  enter their PIN.
                </>
              ) : (
                <>
                  Buka tautan ini sekali di browser tablet kasir. Setelah itu kasir selalu ada di alamat{" "}
                  <b>{tillAddress}</b> di tablet itu (bisa ditambahkan ke layar utama) — staf tinggal pilih
                  nama dan masukkan PIN.
                </>
              )}
            </HelpTip>
          </h2>
          {b && (
            <span className={b.till_device_lock ? "pill-good gap-1" : "pill-quiet"}>
              {b.till_device_lock && <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />}
              {b.till_device_lock ? t("Satu perangkat saja", "Single-device lock") : t("Semua perangkat", "Any device")}
            </span>
          )}
        </div>
        <Plate className="space-y-4 px-5 py-5 sm:px-6">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="surface-inset rounded-2xl p-4">
              <p className="text-[13px] font-semibold">
                {t("Cara 1 — Langsung di tablet", "Option 1 — Direct on tablet")}
              </p>
              <p className="ink-soft mt-1 text-xs leading-relaxed">
                {isEn ? (
                  <>
                    Open <span className="font-mono font-semibold text-[color:var(--ink)] [overflow-wrap:anywhere]">{tillAddress}</span> on the cashier tablet and sign in once with the owner phone and PIN. No link needed. After that the till stays at that address on the tablet (add it to the home screen); staff just pick their name and enter their PIN.
                  </>
                ) : (
                  <>
                    Buka <span className="font-mono font-semibold text-[color:var(--ink)] [overflow-wrap:anywhere]">{tillAddress}</span> di tablet kasir lalu masuk sekali dengan nomor HP dan PIN pemilik. Tidak perlu tautan. Setelah itu kasir selalu ada di alamat itu (bisa ditambahkan ke layar utama); staf tinggal pilih nama dan masukkan PIN.
                  </>
                )}
              </p>
            </div>
            <div className="surface-inset flex flex-col justify-between gap-2.5 rounded-2xl p-4">
              <div>
                <p className="text-[13px] font-semibold">
                  {t("Cara 2 — Kirim tautan kasir", "Option 2 — Send pairing link")}
                </p>
                <p className="ink-soft mt-1 text-xs leading-relaxed">
                  {t(
                    "Berlaku terus sampai kamu memutuskannya, dan hanya membuka layar kasir — tidak bisa melihat laporan atau pengaturan ini.",
                    "Stays valid until you revoke it, and opens the POS till only — staff cannot access reports or settings."
                  )}
                </p>
              </div>
              {pairing ? (
                <CopyField value={pairing} />
              ) : (
                <div>
                  <SaveError text={now.errorOf("pairing")} className="mb-3" />
                  <button onClick={generatePairing} disabled={linkBusy} className="btn-accent min-h-[44px] w-full px-4 py-2.5 text-sm xl:min-h-0">
                    {linkBusy ? t("Membuat…", "Creating…") : t("Buat tautan kasir", "Generate POS link")}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* kasir-1 — the till on one tablet only. Off until the owner turns it on. */}
          {b && (
            <div className="hairline-t pt-3">
              <label className="flex min-h-[44px] cursor-pointer items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={!!b.till_device_lock}
                  disabled={now.busy === "lock"}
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
                            "Aktif. Perangkat pertama yang masuk dengan PIN yang benar menjadi kasir; setelah itu perangkat lain ditolak. Jadi masuk dulu di tablet kafe.",
                            "Enabled. The first device to sign in with a valid PIN becomes the till; other devices will be blocked. So sign in on the café's tablet first."
                          )
                      : t(
                          "Kalau dinyalakan, kasir hanya bisa dibuka di satu tablet. Staf yang tahu tautan dan PIN tidak bisa membukanya di HP sendiri.",
                          "When enabled, the POS only opens on one tablet. Staff who know the link and PIN cannot open it on their own phones."
                        )}
                  </span>
                  {b.till_device_lock && (
                    <span className="ink-faint mt-0.5 block text-xs">
                      {t(
                        'Ganti tablet? Matikan pilihan ini, nyalakan lagi, lalu masuk di tablet yang baru. "Tablet hilang?" di bawah hanya untuk tablet yang hilang atau dicuri: printer ikut berhenti.',
                        'Switching tablets? Turn this off and on again, then sign in on the new tablet. "Lost tablet?" below is only for a lost or stolen one: the printers stop too.'
                      )}
                    </span>
                  )}
                </span>
              </label>
              <SaveError text={now.errorOf("lock")} className="mt-3" />
            </div>
          )}

          {/* M15-T8 — the tablet is lost, stolen, or wiped */}
          <div className="hairline-t pt-3">
            {confirmRepair ? (
              <div className="space-y-2">
                <p className="text-sm font-medium">{t("Putuskan semua perangkat?", "Disconnect all devices?")}</p>
                <p className="ink-soft text-xs">
                  {t(
                    "Semua tautan kasir lama berhenti berlaku, dan kasir yang sedang terbuka — termasuk tablet yang masih bagus — langsung keluar. Pakai ini kalau tablet hilang atau dicuri. Setelah itu buka tautan baru di perangkat pengganti, kasir tinggal masuk lagi dengan PIN. Kedua printer juga berhenti: struk dan slip dapur baru keluar lagi setelah kode printer yang baru dipasang di tablet kafe. Transaksi yang sudah tercatat tidak berubah.",
                    "All old POS links stop working and any active till sessions — including working tablets — are signed out immediately. Use this if a tablet is lost or stolen, then open the new link on the replacement device. Both printers stop too: receipts and kitchen slips only print again once new printer codes are entered on the café tablet. Past transactions are unaffected."
                  )}
                </p>
                <SaveError text={now.errorOf("repair")} className="!my-3" />
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={repairDevices}
                    disabled={linkBusy}
                    className="btn-danger min-h-[44px] px-4 py-2 text-sm xl:min-h-0"
                  >
                    {linkBusy ? t("Memutuskan…", "Disconnecting…") : t("Ya, putuskan semua", "Yes, disconnect all")}
                  </button>
                  <button
                    onClick={() => {
                      now.clear();
                      setConfirmRepair(false);
                    }}
                    className="btn-quiet min-h-[44px] px-4 py-2 text-sm xl:min-h-0">
                    {t("Batal", "Cancel")}
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={() => setConfirmRepair(true)}
                className="ink-soft inline-flex min-h-[44px] items-center text-left text-xs font-medium underline [text-wrap:balance] decoration-[color:var(--hairline-strong)] underline-offset-[3px] transition-colors hover:text-[color:var(--bad)] hover:decoration-current xl:min-h-0"
              >
                {t("Tablet hilang? Putuskan perangkat lama & buat tautan baru", "Lost tablet? Disconnect old devices & create a new link")}
              </button>
            )}
          </div>
        </Plate>
      </section>

      {/* prt-4: printer device tokens */}
      <div id="printer">
        <PrinterTokens key={cutOff} />
      </div>

      {/* till-5a: the café's details printed under its name on every receipt */}
      <div id="struk">
        <ReceiptDetails business={b} loading={business.loading} failed={!!business.error && !b} onSaved={business.reload} />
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
        <Plate className="space-y-4 px-5 py-5 sm:px-6">
          <p className="ink-soft text-sm">
            {t(
              "Satu tautan untuk semua meja, berlaku terus tanpa batas waktu. Hanya membuka menu dan mengirim pesanan — tidak bisa melihat stok, modal, atau dashboard.",
              "One link for every table, valid indefinitely. Only shows the menu and submits orders — guests cannot see stock, costs, or the dashboard."
            )}
          </p>
          <ol className="surface-inset grid gap-2 rounded-2xl px-4 py-3 text-xs sm:grid-cols-3">
            <li className="flex items-center gap-2">
              <span className="pill-quiet tabular-nums">1</span>
              <span className="ink-soft">{t("Buat tautan & kode QR", "Generate link & QR")}</span>
            </li>
            <li className="flex items-center gap-2">
              <span className="pill-quiet tabular-nums">2</span>
              <span className="ink-soft">{t("Cetak & tempel di meja", "Print & place on tables")}</span>
            </li>
            <li className="flex items-center gap-2">
              <span className="pill-quiet tabular-nums">3</span>
              <span className="ink-soft">{t("Pesanan masuk antrean kasir", "Orders queue at POS")}</span>
            </li>
          </ol>
          {menuLink ? (
            <div className="space-y-3">
              <CopyField value={menuLink} />
              {menuQr && (
                <div className="flex flex-wrap items-center gap-4 pt-1">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={menuQr}
                    alt={t("Kode QR menu", "Menu QR code")}
                    className="h-52 w-52 rounded-2xl bg-white p-2 ring-1 ring-[color:var(--border)]"
                  />
                  <div className="min-w-0 space-y-2">
                    <p className="ink-soft max-w-xs text-xs leading-relaxed">
                      {t(
                        "Cetak dan pasang di meja. Tamu cukup pindai dengan kamera HP untuk melihat menu dan memesan.",
                        "Print and place on tables. Guests scan with their phone camera to browse the menu and order."
                      )}
                    </p>
                    <a href={menuQr} download="menu-qr.png" className="btn-quiet inline-flex min-h-[44px] px-4 py-2 text-sm xl:min-h-0">
                      <IconDownload className="h-4 w-4" /> {t("Unduh QR (PNG)", "Download QR (PNG)")}
                    </a>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div>
              <SaveError text={now.errorOf("menu")} className="mb-3" />
              <button onClick={generateMenuLink} disabled={now.busy === "menu"} className="btn-accent min-h-[44px] px-5 py-2.5 text-sm xl:min-h-0">
                {now.busy === "menu" ? t("Membuat…", "Creating…") : t("Buat tautan menu QR", "Generate QR menu link")}
              </button>
            </div>
          )}
        </Plate>
      </section>

      {/* Stock template */}
      <section id="template">
        <h2 className="mb-2 section-title">{t("Template stok", "Stock template")}</h2>
        <Plate className="space-y-3.5 px-5 py-5 sm:px-6">
          <p className="ink-soft max-w-xl text-sm">
            {t(
              "Isi template Excel ini lalu kirim ke asisten WhatsApp untuk mengisi stok awal sekaligus. Bisa juga langsung foto buku stok — nanti dibaca otomatis.",
              "Fill in this Excel template and send it to the WhatsApp assistant to import opening stock in bulk, or snap a photo of your stock sheet for automatic reading."
            )}
          </p>
          <p className="surface-inset ink-faint rounded-xl px-3.5 py-2.5 text-xs">
            <span className="font-medium text-[color:var(--ink-soft)]">{t("Kolom di berkas:", "Columns included:")}</span>{" "}
            {t(
              "Nama · Satuan · Stok awal · Harga modal · Harga jual · Batas minimum",
              "Name · Unit · Opening stock · Cost price · Sell price · Reorder threshold"
            )}
          </p>
          <div>
            <button
              onClick={() => downloadTemplate("stock-template", isEn ? "stock-template.xlsx" : "template-stok.xlsx")}
              className="btn-quiet min-h-[44px] px-4 py-2.5 text-sm xl:min-h-0"
            >
              <IconDownload className="h-4 w-4" /> {t("Unduh template-stok.xlsx", "Download stock-template.xlsx")}
            </button>
            <SaveError text={now.errorOf("stock-template")} className="mt-3" />
          </div>
        </Plate>
      </section>

      {/* Catalogue import (M4-T6) */}
      <section id="impor">
        <h2 className="mb-2 section-title">{t("Impor katalog", "Catalog import")}</h2>
        <Plate className="space-y-3.5 px-5 py-5 sm:px-6">
          <p className="ink-soft max-w-xl text-sm">
            {t(
              "Satu berkas Excel untuk seluruh menu dan bahan. Semua baris diperiksa dulu — kalau ada yang salah, tidak ada yang disimpan dan setiap baris bermasalah disebutkan.",
              "One Excel workbook for your full menu and ingredients. Every row is validated first — if anything fails, nothing is saved and each issue is listed."
            )}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {(isEn
              ? ["Items", "Variants", "Modifiers", "Units", "Conversions", "Recipes"]
              : ["Barang", "Varian", "Pilihan", "Satuan", "Konversi", "Resep"]
            ).map((tab) => (
              <span key={tab} className="pill-quiet">
                {tab}
              </span>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3 pt-0.5">
            <button
              onClick={() => downloadTemplate("catalog-template", isEn ? "catalog-template.xlsx" : "template-katalog.xlsx")}
              className="btn-quiet min-h-[44px] px-4 py-2.5 text-sm xl:min-h-0"
            >
              <IconDownload className="h-4 w-4" /> {t("Unduh template-katalog.xlsx", "Download catalog-template.xlsx")}
            </button>
            {/* Straight under its own button on a phone, under both when they share a row. */}
            <div className="w-full empty:hidden sm:order-last">
              <SaveError text={now.errorOf("catalog-template")} />
            </div>
            <label className="btn-accent min-h-[44px] cursor-pointer px-4 py-2.5 text-sm focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[color:var(--accent)] xl:min-h-0">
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
            <div className={`notice mt-1 max-w-xl notice-${importResult.tone}`} role={importResult.tone === "bad" ? "alert" : "status"}>
              <p>{importResult.message}</p>
              {importResult.problems && (
                <ul className="mt-2 list-disc space-y-1 pl-4 font-normal [overflow-wrap:anywhere]">
                  {importResult.problems.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </Plate>
      </section>

      </div>

      <Sheet
        open={offFor !== null}
        onClose={() => now.busy !== "deactivate" && setOffFor(null)}
        title={t(`Nonaktifkan ${offFor?.name ?? ""}?`, `Deactivate ${offFor?.name ?? ""}?`)}
        footer={
          offFor ? (
            <div>
              <SaveError text={now.errorOf("deactivate")} className="mb-3" />
              <div className="flex flex-col gap-2 sm:flex-row-reverse">
                <button onClick={() => deactivate(offFor)} disabled={now.busy === "deactivate"} className="btn-danger flex-1 py-3">
                  {now.busy === "deactivate" ? t("Menyimpan…", "Saving…") : t("Nonaktifkan", "Deactivate")}
                </button>
                <button onClick={() => setOffFor(null)} disabled={now.busy === "deactivate"} className="btn-quiet flex-1 px-4 py-3">
                  {t("Batal", "Cancel")}
                </button>
              </div>
            </div>
          ) : undefined
        }
      >
        <p className="ink-soft pb-1 text-sm leading-relaxed">
          {t(
            `${offFor?.name} tidak bisa masuk ke kasir lagi. Catatan penjualannya tetap ada, dan bisa kamu aktifkan lagi kapan saja dengan PIN yang sama.`,
            `${offFor?.name} can no longer sign in at the till. Their past sales stay, and you can reactivate them any time with the same PIN.`
          )}
        </p>
      </Sheet>

      <Sheet
        open={pinFor !== null}
        dirty={!pinBusy && pinDraft !== ""}
        onClose={() => {
          setPinSubmitted(false);
          setPinFor(null);
        }}
        title={t(`Ganti PIN ${pinFor?.name ?? ""}`, `Change PIN for ${pinFor?.name ?? ""}`)}
        footer={
          pinFor ? (
            <div>
              <SaveError text={pinError} className="mb-3" />
              <button
                onClick={resetPin}
                disabled={pinBusy}
                data-incomplete={pinDraft.length !== 4 ? "true" : undefined}
                className="btn-accent w-full py-3.5"
              >
                {pinBusy ? t("Menyimpan…", "Saving…") : t("Simpan PIN baru", "Save new PIN")}
              </button>
              <FormHint
                missing={pinDraft.length !== 4 ? t("PIN baru harus 4 angka", "New PIN must be 4 digits") : null}
                className={pinSubmitted && pinDraft.length !== 4 ? "!text-[color:var(--bad)] font-medium" : ""}
              />
            </div>
          ) : undefined
        }
      >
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
              aria-invalid={pinSubmitted && pinDraft.length !== 4 ? true : undefined}
              onChange={(e) => setPinDraft(e.target.value.replace(/\D/g, ""))}
              placeholder="••••"
              required
            />
          </label>
        </div>
      </Sheet>

      <Sheet
        open={staffSheet}
        dirty={!staffBusy && (staffDraft.name.trim() !== "" || staffDraft.pin !== "")}
        onClose={() => {
          setStaffSubmitted(false);
          setStaffSheet(false);
          setStaffDraft({ name: "", pin: "", role: "staff" });
        }}
        title={t("Staf baru", "New staff member")}
        footer={
          staffSheet ? (
            <div>
              {staffError && (
                <p className="notice notice-bad mb-3" role="alert">
                  {staffError}
                </p>
              )}
              <button
                onClick={createStaff}
                disabled={staffBusy}
                data-incomplete={staffMissing ? "true" : undefined}
                className="btn-accent w-full py-3.5"
              >
                {staffBusy ? t("Menyimpan…", "Saving…") : t("Tambah staf", "Add staff")}
              </button>
              <FormHint
                missing={staffMissing}
                className={staffSubmitted && staffMissing ? "!text-[color:var(--bad)] font-medium" : ""}
              />
            </div>
          ) : undefined
        }
      >
        <div className="space-y-3">
          <label className="block">
            <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Nama", "Name")}</span>
            <input
              className="field"
              value={staffDraft.name}
              aria-invalid={staffSubmitted && !staffDraft.name.trim() ? true : undefined}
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
              aria-invalid={staffSubmitted && staffDraft.pin.length !== 4 ? true : undefined}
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
  failed,
  onSaved,
}: {
  business: Business | null;
  ownerName?: string;
  loading: boolean;
  failed: boolean;
  onSaved: () => void;
}) {
  const { t } = useLang();
  const mutate = useOwnerMutation();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const { busy, press, errorOf } = usePressSave();
  useUnsaved(name.trim() !== "" || phone.trim() !== "");
  const numbers = business?.extra_owner_numbers ?? [];
  const addMissing = !name.trim() || !phone.trim();

  async function add() {
    if (addMissing) {
      setSubmitted(true);
      return;
    }
    await press("add", async () => {
      await mutate("/api/business/owner-numbers", { name: name.trim(), phone: phone.trim() });
      setName("");
      setPhone("");
      setSubmitted(false);
      onSaved();
    });
  }

  const remove = (number: string) =>
    press(
      number,
      async () => {
        await mutate(`/api/business/owner-numbers/${number}`, undefined, "DELETE");
        onSaved();
      },
      t("Gagal menghapus nomor. Coba lagi.", "Could not remove the number. Try again.")
    );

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
      <WhatsAppLink />
      {loading && !business ? (
        <Skeleton className="h-32" />
      ) : failed ? (
        <Plate>
          <ErrorState onRetry={onSaved} />
        </Plate>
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
              <li key={n.phone} className="list-row flex-wrap">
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
                <SaveError text={errorOf(n.phone)} row />
              </li>
            ))}
          </ul>
          <form
            className="mt-4 space-y-3 pt-4"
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
                  aria-invalid={submitted && !name.trim() ? true : undefined}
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
                  aria-invalid={submitted && !phone.trim() ? true : undefined}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder={t("0812… atau +60 12…", "0812… or +60 12…")}
                />
              </label>
              <button
                type="submit"
                disabled={busy !== null}
                data-incomplete={addMissing ? "true" : undefined}
                className="btn-quiet min-h-[44px] px-3.5 py-2.5 text-sm xl:min-h-0"
              >
                <IconPlus className="h-4 w-4" /> {busy === "add" ? t("Menambah…", "Adding…") : t("Tambah nomor", "Add number")}
              </button>
            </div>
          </form>
          <SaveError text={errorOf("add")} className="mt-3" />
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
function ReceiptDetails({
  business,
  loading,
  failed,
  onSaved,
}: {
  business: Business | null;
  loading: boolean;
  failed: boolean;
  onSaved: () => void;
}) {
  const { lang, isEn, t } = useLang();
  const detailFields = isEn ? DETAIL_FIELDS_EN : DETAIL_FIELDS_ID;
  const mutate = useOwnerMutation();
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const { busy: saving, press, errorOf } = usePressSave();
  const busy = saving !== null;
  // Owner rule (2 Dec): a field turns red only after a Save tap that was blocked, never while typing.
  const [tried, setTried] = useState(false);
  const stored: Record<string, string> = {
    address: business?.address ?? "",
    contact_phone: business?.contact_phone ?? "",
    instagram: business?.instagram ?? "",
    receipt_footer: business?.receipt_footer ?? "",
  };
  const current = draft ?? stored;
  const seen = useSeen();
  const changed = !sameDraft(current, stored);
  useUnsaved(changed);
  // The receipt needs an address and a number; Instagram is a bonus.
  const missing = [
    !current.address.trim() && t("alamat", "address"),
    !current.contact_phone.trim() && t("nomor telepon", "phone number"),
  ].filter(Boolean);
  const problems = detailFields.map((f) => [f.key, detailProblem(f.key, current[f.key], lang)] as const);
  const hasProblem = problems.some(([, p]) => p);

  async function save() {
    if (hasProblem) {
      setTried(true);
      return;
    }
    await press("details", async () => {
      const typed = Object.fromEntries(Object.entries(current).map(([k, v]) => [k, v.trim()]));
      await mutate("/api/business", changesOnly(stored, typed, seen.over(business)), "PATCH").catch((e) => {
        seen.learn(e);
        throw e;
      });
      seen.forget();
      setDraft(null);
      setTried(false);
      onSaved();
    });
  }

  /** The two boxes save at once, like a light switch. */
  const flip = (id: "logo" | "mode", change: Record<string, unknown>) =>
    press(id, async () => {
      await mutate("/api/business", change, "PATCH");
      onSaved();
    });

  const askMode = (business?.receipt_mode ?? "always") === "ask";
  const fieldByKey = (key: "address" | "contact_phone" | "instagram" | "receipt_footer") =>
    detailFields.find((f) => f.key === key)!;
  const renderField = (key: "address" | "contact_phone" | "instagram" | "receipt_footer") => {
    const f = fieldByKey(key);
    const problem = tried ? problems.find(([k]) => k === f.key)?.[1] ?? null : null;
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
  };

  return (
    <section>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 section-title">
          {t("Data di struk", "Receipt details")}
          <HelpTip title={t("Data di struk", "Receipt details")}>
            {t(
              "Dicetak di bawah nama usaha pada setiap struk pelanggan, dan tampil di struk digital. Kosongkan yang tidak ingin dicetak.",
              "Printed below the business name on every customer receipt and shown on digital receipts. Leave any field blank to omit it."
            )}
          </HelpTip>
        </h2>
        {business && (
          <span className="pill-quiet">
            {askMode ? t("Tanya sebelum cetak", "Ask before printing") : t("Cetak otomatis", "Auto-print")}
          </span>
        )}
      </div>
      {loading && !business ? (
        <Skeleton className="h-40" />
      ) : failed ? (
        <Plate>
          <ErrorState onRetry={onSaved} />
        </Plate>
      ) : (
        <Plate className="space-y-4 px-5 py-5 sm:px-6">
          {missing.length > 0 && (
            <p className="notice notice-warn text-xs sm:text-sm" role="status">
              {isEn
                ? `Fill in ${missing.join(" and ")} before printing your first receipt — blank fields are omitted.`
                : `Isi ${missing.join(" dan ")} sebelum struk pertama dicetak — yang kosong tidak dicetak.`}
            </p>
          )}
          <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1fr)_15rem] lg:items-start">
            <div className="space-y-3">
              {/* till-12: the signage lettering at the top of every receipt (Poernama wordmark only) */}
              {business?.name === "Poernama" && (
                <label className="flex min-h-[44px] cursor-pointer items-start gap-3 pb-1">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={!!business?.receipt_logo}
                    disabled={busy}
                    onChange={(e) => void flip("logo", { receipt_logo: e.target.checked })}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">{t("Cetak logo di atas struk", "Print logo at top of receipt")}</span>
                    <span className="ink-faint block text-xs">
                      {t(
                        "Huruf papan nama Poernama, dicetak hitam-putih selebar dua pertiga kertas. Tidak dicentang: nama usaha dalam huruf biasa.",
                        "Prints the Poernama wordmark in black and white across two-thirds of the paper width. Unchecked: prints the business name in plain text."
                      )}
                    </span>
                  </span>
                </label>
              )}
              <SaveError text={errorOf("logo")} />
              {renderField("address")}
              <div className="grid gap-3 sm:grid-cols-2">
                {renderField("contact_phone")}
                {renderField("instagram")}
              </div>
              {renderField("receipt_footer")}
              <SaveError text={errorOf("details")} />
              <button onClick={save} disabled={!changed || busy} data-incomplete={hasProblem ? "true" : undefined} className="btn-accent px-5 py-2.5 text-sm">
                {saving === "details" ? t("Menyimpan…", "Saving…") : t("Simpan data struk", "Save receipt details")}
              </button>
            </div>
            <div className="min-w-0 text-center" aria-label={t("Pratinjau bagian atas dan bawah struk", "Receipt header and footer preview")}>
              <p className="ink-soft mb-2.5 text-xs font-medium">
                {t("Pratinjau struk", "Receipt preview")}
              </p>
              <div className="border-y border-dashed border-[color:var(--border)] px-1 py-3.5 text-center font-mono text-xs leading-relaxed">
                {business?.name === "Poernama" && business?.receipt_logo ? (
                  <Wordmark className="mx-auto mb-1.5 w-28 text-[color:var(--ink)]" title={t("Pratinjau logo struk", "Receipt logo preview")} />
                ) : (
                  <p className="font-sans text-sm font-semibold tracking-tight text-[color:var(--ink)]">
                    {business?.name || t("Nama usaha", "Business name")}
                  </p>
                )}
                {current.address.trim() && <p className="ink-soft mt-0.5 break-words">{current.address.trim()}</p>}
                {(current.contact_phone.trim() || current.instagram.trim()) && (
                  <p className="ink-faint mt-0.5 break-words">
                    {[current.contact_phone.trim(), current.instagram.trim()].filter(Boolean).join(" · ")}
                  </p>
                )}
                <div className="my-2.5 border-t border-dashed border-[color:var(--border)]" aria-hidden />
                <div className="ink-faint flex justify-between text-xs tabular-nums">
                  <span>1× {t("Kopi Susu", "Latte")}</span>
                  <span>{formatRupiah(25000, lang)}</span>
                </div>
                <div className="my-2.5 border-t border-dashed border-[color:var(--border)]" aria-hidden />
                {current.receipt_footer.trim() && (
                  <p className="ink-soft mb-1 break-words">{current.receipt_footer.trim()}</p>
                )}
                <p className="ink-faint">{t("Terima kasih!", "Thank you!")}</p>
              </div>
            </div>
          </div>
          <label className="hairline-t flex min-h-[44px] cursor-pointer items-start gap-3 pt-3">
            <input
              type="checkbox"
              className="mt-1"
              checked={askMode}
              disabled={busy}
              onChange={(e) => void flip("mode", { receipt_mode: e.target.checked ? "ask" : "always" })}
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
          <SaveError text={errorOf("mode")} className="!mt-3" />
        </Plate>
      )}
    </section>
  );
}
