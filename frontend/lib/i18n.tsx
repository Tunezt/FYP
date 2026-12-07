"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

export type Lang = "id" | "en";

export const LANG_STORAGE_KEY = "wp_lang";

let activeLang: Lang = "id";

export function normalizeLang(value?: string | null): Lang {
  return value && value.toLowerCase().startsWith("en") ? "en" : "id";
}

export function getActiveLang(): Lang {
  return activeLang;
}

type LangContextValue = {
  lang: Lang;
  isEn: boolean;
  setLang: (next: Lang) => void;
  syncLang: (pref?: string | null) => void;
  t: (idText: string, enText: string) => string;
};

const LangContext = createContext<LangContextValue>({
  lang: "id",
  isEn: false,
  setLang: () => {},
  syncLang: () => {},
  t: (idText) => idText,
});

export function LangProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>("id");

  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search).get("lang");
      const stored = localStorage.getItem(LANG_STORAGE_KEY);
      const initial = qs ? normalizeLang(qs) : stored ? normalizeLang(stored) : "id";
      activeLang = initial;
      setLangState(initial);
      document.documentElement.lang = initial;
    } catch {
      /* ignore storage errors in restricted contexts */
    }
  }, []);

  const setLang = useCallback((next: Lang) => {
    activeLang = next;
    setLangState(next);
    if (typeof document !== "undefined") {
      document.documentElement.lang = next;
    }
    try {
      localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  }, []);

  const syncLang = useCallback(
    (pref?: string | null) => {
      if (!pref) return;
      const next = normalizeLang(pref);
      if (next !== activeLang) {
        setLang(next);
      }
    },
    [setLang]
  );

  const value = useMemo<LangContextValue>(
    () => ({
      lang,
      isEn: lang === "en",
      setLang,
      syncLang,
      t: (idText: string, enText: string) => (lang === "en" ? enText : idText),
    }),
    [lang, setLang, syncLang]
  );

  return <LangContext.Provider value={value}>{children}</LangContext.Provider>;
}

export function useLang() {
  return useContext(LangContext);
}

// ── Backend API error translation (keeps backend Indonesian AST contract intact) ──

const EXACT_API_ERRORS: Record<string, string> = {
  "PIN salah": "Incorrect PIN.",
  "PIN salah.": "Incorrect PIN.",
  "PIN pemilik atau manajer salah": "Incorrect owner or manager PIN.",
  "PIN pemilik atau manajer salah.": "Incorrect owner or manager PIN.",
  "PIN harus 4 angka.": "PIN must be 4 digits.",
  "Nomor HP tidak terdaftar.": "Phone number is not registered.",
  "Nomor HP atau PIN salah.": "Incorrect phone number or PIN.",
  "Sesi habis, silakan masuk lagi.": "Session expired. Please sign in again.",
  "Sesi kasir tidak valid.": "Cashier session is invalid.",
  "Tautan kasir tidak ditemukan atau sudah tidak berlaku.": "Cashier link was not found or is no longer valid.",
  "Tautan menu tidak ditemukan.": "Menu link was not found.",
  "Struk tidak ditemukan.": "Receipt not found.",
  "Pesanan tidak ditemukan.": "Order not found.",
  "Barang tidak ditemukan.": "Item not found.",
  "Pelanggan tidak ditemukan.": "Customer not found.",
  "Staf tidak ditemukan.": "Staff member not found.",
  "Promo tidak ditemukan.": "Promo not found.",
  "Voucher tidak ditemukan.": "Voucher not found.",
  "Kode voucher tidak ditemukan.": "Voucher code not found.",
  "Kode voucher tidak dikenali": "Voucher code not recognized.",
  "Kode voucher sudah tidak aktif.": "Voucher code is no longer active.",
  "Voucher ini sudah dinonaktifkan": "This voucher has been deactivated.",
  "Voucher ini belum berlaku": "This voucher is not active yet.",
  "Kode voucher sudah kedaluwarsa.": "Voucher code has expired.",
  "Voucher ini sudah kedaluwarsa": "This voucher has expired.",
  "Kode voucher sudah habis dipakai.": "Voucher code has reached its usage limit.",
  "Voucher ini sudah terpakai": "This voucher has already been used.",
  "Voucher tidak bisa dipakai": "This voucher cannot be used.",
  "Perhitungan harga tidak valid": "Invalid price calculation.",
  "Nomor HP ini sudah terdaftar atas pelanggan lain": "This phone number is already registered to another customer.",
  "Pelanggan tidak ditemukan atau sudah tidak aktif": "Customer not found or no longer active.",
  "Shift belum dibuka. Buka shift dulu sebelum menerima pembayaran.": "Shift is not open yet. Open a shift before taking payments.",
  "Shift sudah dibuka.": "A shift is already open.",
  "Tidak ada shift yang terbuka.": "No open shift found.",
  "Nama barang tidak boleh kosong.": "Item name cannot be empty.",
  "Nama barang sudah dipakai.": "Item name is already in use.",
  "Nama staf tidak boleh kosong.": "Staff name cannot be empty.",
  "Nama pelanggan tidak boleh kosong.": "Customer name cannot be empty.",
  "Nomor HP sudah dipakai pelanggan lain.": "Phone number is already used by another customer.",
  "Transaksi ini sudah dibatalkan.": "This transaction has already been voided.",
  "Transaksi ini sudah dikembalikan.": "This transaction has already been refunded.",
  "Pesanan sudah dibayar.": "This order has already been paid.",
  "Pesanan sudah dibatalkan.": "This order has already been cancelled.",
  "Diskon perlu PIN pemilik atau manajer.": "Discounts require an owner or manager PIN.",
  "Alasan wajib diisi.": "A reason is required.",
  "Tidak bisa terhubung ke server.": "Could not connect to the server.",
  "Koneksi terputus.": "Connection lost.",
};

const PATTERN_API_ERRORS: [RegExp, (...m: string[]) => string][] = [
  [
    /^Perangkat ini sudah diputus.*/i,
    () => "This device was disconnected by the owner. Re-pair the tablet from Settings.",
  ],
  [
    /^Perangkat ini tidak terdaftar.*/i,
    () => "This device is not authorized for the till. Use the paired tablet or reset pairing in Settings.",
  ],
  [
    /^Shift belum dibuka.*/i,
    () => "Shift is not open yet. Open a shift before taking payments.",
  ],
  [
    /^Terlalu banyak percobaan.*tunggu\s+(\d+)\s+detik/i,
    (_all, secs) => `Too many failed attempts. Wait ${secs} seconds before trying again.`,
  ],
  [
    /^Terlalu banyak percobaan.*tunggu\s+(\d+)\s+menit/i,
    (_all, mins) => `Too many failed attempts. Wait ${mins} minute${mins === "1" ? "" : "s"} before trying again.`,
  ],
  [
    /^Minimal belanja\s+Rp\s*([\d.,]+)/i,
    (_all, amt) => `Minimum spend is Rp ${amt.replace(/\./g, ",")}.`,
  ],
  [
    /^Voucher ini berlaku untuk belanja minimal\s+Rp\s*([\d.,]+)/i,
    (_all, amt) => `This voucher requires a minimum spend of Rp ${amt.replace(/\./g, ",")}.`,
  ],
  [
    /^Stok\s+(.+?)\s+tidak cukup.*?(?:tersisa|sisa)\s+([\d.,]+)\s*(.*)$/i,
    (_all, name, left, unit) => `Not enough stock for ${name} (${left.replace(",", ".")}${unit ? ` ${unit.trim()}` : ""} left).`,
  ],
  [
    /^Meja\s+(.+?)\s+sudah punya tagihan/i,
    (_all, tbl) => `Table ${tbl} already has an open bill.`,
  ],
  [
    /^Pesanan berubah.*muat ulang/i,
    () => "Order was updated elsewhere. Refresh and try again.",
  ],
  [
    /^Harga berubah.*/i,
    () => "Prices have changed since this order was created. Refresh to update.",
  ],
  [
    /^Gagal membaca nota.*/i,
    () => "Could not read the receipt photo. Try again or enter it manually.",
  ],
  [
    /^Tanggal.*masa depan/i,
    () => "Date cannot be in the future.",
  ],
  [
    /^Tanggal.*sebelum usaha/i,
    () => "Date cannot be earlier than when the business was created.",
  ],
  [
    /^Nomor WhatsApp.*tidak valid/i,
    () => "Invalid WhatsApp number format.",
  ],
  [
    /^Nomor tersebut sudah terdaftar/i,
    () => "This number is already registered.",
  ],
  [
    /^Diskon tidak boleh melebihi/i,
    () => "Discount cannot exceed the subtotal.",
  ],
];

export function translateApiError(detail: string, lang: Lang = activeLang): string {
  if (lang !== "en" || !detail) return detail;
  const trimmed = detail.trim();
  if (EXACT_API_ERRORS[trimmed]) return EXACT_API_ERRORS[trimmed];
  for (const [re, format] of PATTERN_API_ERRORS) {
    const match = trimmed.match(re);
    if (match) return format(...match);
  }
  return detail;
}
