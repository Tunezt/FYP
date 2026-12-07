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
  // Auth & PINs
  "PIN salah": "Incorrect PIN.",
  "PIN salah — coba lagi": "Incorrect PIN — try again.",
  "PIN pemilik atau manajer salah": "Incorrect owner or manager PIN.",
  "PIN manajer salah — minta pemilik atau manajer untuk memasukkan PIN-nya":
    "Incorrect manager PIN — ask the owner or manager to enter their PIN.",
  "Diskon perlu PIN pemilik atau manajer": "Discounts require an owner or manager PIN.",
  "Diskon perlu PIN manajer — minta pemilik atau manajer memasukkan PIN-nya":
    "Discounts require a manager PIN — ask the owner or manager to enter their PIN.",
  "PIN harus 4 angka": "PIN must be 4 digits.",
  "Nomor HP tidak terdaftar": "Phone number is not registered.",
  "Nomor HP atau PIN salah": "Incorrect phone number or PIN.",
  "Nomor atau PIN salah — coba lagi": "Incorrect phone number or PIN — try again.",
  "Kodenya sudah kedaluwarsa — minta kode baru ya": "Code has expired — request a new one.",
  "Terlalu banyak percobaan — minta kode baru ya": "Too many attempts — request a new code.",
  "Kodenya salah — cek lagi ya": "Incorrect code — please check and try again.",
  "Sesi pendaftaran sudah berakhir — verifikasi nomormu lagi ya":
    "Registration session expired — verify your number again.",
  "Sesi pendaftaran tidak dikenali — mulai lagi dari halaman masuk":
    "Registration session not recognized — start again from sign in.",
  "Nomor ini sudah punya usaha terdaftar — silakan masuk saja":
    "This number already has a registered business — please sign in.",
  "Belum masuk — silakan masuk dulu ya": "Not signed in — please sign in first.",
  "Sesi sudah berakhir — silakan masuk lagi ya": "Session expired — please sign in again.",
  "Sesi habis, silakan masuk lagi": "Session expired — please sign in again.",
  "Sesi kasir tidak valid": "Cashier session is invalid.",
  "Peran pemilik tidak bisa diubah": "The owner role cannot be changed.",
  "Akun pemilik tidak bisa dinonaktifkan": "The owner account cannot be deactivated.",
  // Pairing & device lock
  "Tautan kasir tidak ditemukan atau sudah tidak berlaku":
    "Cashier link was not found or is no longer valid.",
  "Tautan kasir tidak berlaku — minta tautan baru ke pemilik ya":
    "Cashier link is no longer valid — ask the owner for a new link.",
  "Tautan kasir tidak dikenali": "Cashier link was not recognized.",
  "Perangkat ini sudah tidak dipasangkan — minta tautan kasir baru ke pemilik ya":
    "This device is no longer paired — ask the owner for a new POS link.",
  "Kasir ini hanya bisa dibuka di tablet toko — hubungi pemilik kalau tabletnya diganti":
    "This POS can only be opened on the shop tablet — contact the owner if the tablet was replaced.",
  "Perangkat ini belum bisa dikenali — buka kasir lewat alamat /kasir di tablet toko ya":
    "This device could not be recognized — open the POS via /kasir on the shop tablet.",
  // Menu & public receipt
  "Tautan menu tidak ditemukan": "Menu link was not found.",
  "Tautan menu tidak dikenali": "Menu link was not recognized.",
  "Tautan menu tidak berlaku — pindai ulang kode QR di meja ya":
    "Menu link is no longer valid — please scan the table QR code again.",
  "Struk tidak ditemukan": "Receipt not found.",
  "Struk tidak ditemukan — pindai ulang kode QR dari kasir":
    "Receipt not found — please scan the QR code at the counter again.",
  "Harga menu baru saja berubah — periksa lagi total pesananmu sebelum mengirim":
    "Menu prices just changed — please check your order total before sending.",
  "Antrean pesanan sedang penuh — silakan pesan langsung ke kasir ya":
    "The order queue is full — please order directly at the counter.",
  "Menu tidak ditemukan — coba muat ulang halaman": "Menu item not found — try refreshing the page.",
  "Ukuran menu tidak ditemukan atau sudah tidak tersedia":
    "Menu size not found or no longer available.",
  "Pesanan ini sudah selesai — pesan lagi dari menu ya":
    "This order is already finished — start a new order from the menu.",
  "Pesanan meja ini sudah panjang sekali — tambah pesanan langsung di kasir ya":
    "This table's order has reached its limit — add more items at the counter.",
  "Pilihan tambahan sudah tidak tersedia": "Add-on option is no longer available.",
  // Common entities & CRUD
  "Usaha tidak ditemukan": "Business not found.",
  "Pesanan tidak ditemukan": "Order not found.",
  "Item pesanan tidak ditemukan": "Order item not found.",
  "Transaksi tidak ditemukan": "Transaction not found.",
  "Barang tidak ditemukan": "Item not found.",
  "Varian barang tidak ditemukan": "Item variant not found.",
  "Varian barang tidak ditemukan atau sudah tidak aktif":
    "Item variant not found or no longer active.",
  "Ukuran barang tidak ditemukan atau sudah tidak aktif":
    "Item size not found or no longer active.",
  "Pelanggan tidak ditemukan": "Customer not found.",
  "Pelanggan tidak ditemukan atau sudah tidak aktif": "Customer not found or no longer active.",
  "Staf tidak ditemukan": "Staff member not found.",
  "Supplier tidak ditemukan": "Supplier not found.",
  "Supplier belum dipilih — pilih supplier yang dibayar dulu":
    "No supplier selected — choose a supplier first.",
  "Satuan tidak ditemukan": "Unit not found.",
  "Bahan tidak ditemukan": "Ingredient not found.",
  "Bahan resep tidak ditemukan": "Recipe ingredient not found.",
  "Kelompok pilihan tidak ditemukan": "Option group not found.",
  "Pilihan tidak ditemukan": "Option not found.",
  "Promo tidak ditemukan": "Promo not found.",
  "Voucher tidak ditemukan": "Voucher not found.",
  "Peringatan tidak ditemukan": "Alert not found.",
  "Akun tidak ditemukan": "Account not found.",
  "Aturan jurnal tidak ditemukan": "Posting rule not found.",
  "Pesanan pembelian tidak ditemukan": "Purchase order not found.",
  "Baris pesanan tidak ditemukan": "Order line not found.",
  "Penerimaan barang tidak ditemukan": "Goods receipt not found.",
  "Data percobaan PIN tidak ditemukan": "PIN lockout record not found.",
  "Slip cetak tidak ditemukan": "Print slip not found.",
  // Vouchers & promos
  "Kode voucher tidak ditemukan": "Voucher code not found.",
  "Kode voucher tidak dikenali": "Voucher code not recognized.",
  "Kode voucher sudah tidak aktif": "Voucher code is no longer active.",
  "Voucher ini sudah dinonaktifkan": "This voucher has been deactivated.",
  "Voucher ini belum berlaku": "This voucher is not active yet.",
  "Kode voucher sudah kedaluwarsa": "Voucher code has expired.",
  "Voucher ini sudah kedaluwarsa": "This voucher has expired.",
  "Kode voucher sudah habis dipakai": "Voucher code has reached its usage limit.",
  "Voucher ini sudah terpakai": "This voucher has already been used.",
  "Voucher tidak bisa dipakai": "This voucher cannot be used.",
  "Perhitungan harga tidak valid": "Invalid price calculation.",
  "Pembayaran poin tidak valid": "Invalid points payment.",
  "Perubahan poin tidak boleh nol": "Points adjustment cannot be zero.",
  // Shifts
  "Shift belum dibuka. Buka shift dulu sebelum menerima pembayaran":
    "Shift is not open yet. Open a shift before taking payments.",
  "Shift kamu belum ditutup — tutup dulu sebelum buka yang baru":
    "Your shift is still open — close it before opening a new one.",
  "Shift sudah dibuka": "A shift is already open.",
  "Belum ada shift yang terbuka": "No open shift found.",
  "Tidak ada shift yang terbuka": "No open shift found.",
  "Shift ini sudah ditutup": "This shift is already closed.",
  "Modal awal tidak boleh negatif": "Opening float cannot be negative.",
  "Uang yang dihitung tidak boleh negatif": "Counted cash cannot be negative.",
  // Orders, kitchen & reversals
  "Pesanan ini sudah diproses": "This order has already been processed.",
  "Pesanan sudah dibayar": "This order has already been paid.",
  "Pesanan sudah dibatalkan": "This order has already been cancelled.",
  "Pesanan ini sudah dibayar": "This order has already been paid.",
  "Pesanan ini sudah dibatalkan": "This order has already been cancelled.",
  "Pesanan belum dibayar — dapur hanya menyiapkan pesanan yang sudah dibayar":
    "Order is unpaid — kitchen only prepares paid orders.",
  "Pesanan ini baru saja diubah di perangkat lain — muat ulang dulu, lalu periksa isinya":
    "This order was just updated on another device — refresh and review it first.",
  "Pesanan kosong — tambahkan barang atau batalkan pesanan":
    "Order is empty — add items or cancel the order.",
  "Penjualan harus punya minimal satu barang": "A sale must include at least one item.",
  "Jenis pesanan tidak bisa diubah setelah ada item yang dikirim":
    "Order type cannot be changed after items have been sent.",
  "Item itu tidak ada di tagihan ini, atau jumlahnya melebihi yang dipesan":
    "That item is not on this bill, or the quantity exceeds what was ordered.",
  "Menu di pesanan ini sudah tidak ada — batalkan pesanan dan buat ulang di kasir":
    "An item in this order no longer exists — cancel and recreate the order.",
  "Pilihan tambahan di pesanan ini sudah tidak berlaku — batalkan dan buat ulang di kasir":
    "An add-on in this order is no longer valid — cancel and recreate the order.",
  "Terlalu banyak pesanan tersimpan yang belum dibayar — selesaikan atau batalkan dulu":
    "Too many unpaid saved orders — settle or cancel some first.",
  "Kode transaksi ini dipakai pesanan yang belum dibayar — muat ulang kasir":
    "This transaction code belongs to an unpaid order — refresh the POS.",
  "Transaksi ini sudah dibatalkan": "This transaction has already been voided.",
  "Transaksi ini sudah dikembalikan": "This transaction has already been refunded.",
  "Alasan wajib diisi": "A reason is required.",
  // Validation & receipts / uploads
  "Nomor HP ini sudah terdaftar atas pelanggan lain":
    "This phone number is already registered to another customer.",
  "Nomor HP sudah dipakai pelanggan lain": "Phone number is already used by another customer.",
  "Nama barang tidak boleh kosong": "Item name cannot be empty.",
  "Nama barang sudah dipakai": "Item name is already in use.",
  "Nama staf tidak boleh kosong": "Staff name cannot be empty.",
  "Nama pelanggan tidak boleh kosong": "Customer name cannot be empty.",
  "Tanggal akhir tidak boleh sebelum tanggal awal": "End date cannot be before start date.",
  "Tanggal pengeluaran tidak boleh setelah hari ini": "Expense date cannot be after today.",
  "Tanggal nota tidak boleh setelah hari ini": "Receipt date cannot be after today.",
  "Foto tidak terbaca — pilih foto lagi": "Could not read photo — please select it again.",
  "Jenis foto tidak dikenali — pilih foto JPG atau PNG":
    "Unsupported photo format — please choose a JPG or PNG image.",
  "Jumlah pengeluaran belum benar — harus lebih dari nol":
    "Invalid expense amount — must be greater than zero.",
  "Pembaca foto sedang penuh (maks. 5 foto per menit) — tunggu satu menit lalu coba lagi":
    "Receipt scanner is busy (max 5 photos/min) — wait a minute and try again.",
  "Foto belum bisa dibaca — periksa koneksi lalu coba lagi":
    "Could not read the photo — check your connection and try again.",
  "Foto ini terbaca sebagai catatan stok, bukan nota belanja — hitung stok dicatat di halaman Stok":
    "This photo looks like a stock count, not a purchase receipt — record stock counts in Inventory.",
  "Tidak ada daftar belanja yang terbaca di foto ini — foto ulang notanya lebih dekat dan terang, atau catat manual lewat Tambah pengeluaran":
    "No purchase items were found in this photo — retake closer in brighter light, or add the expense manually.",
  "Foto nota tidak dikenali — foto ulang notanya":
    "Receipt photo not recognized — please take another photo.",
  "Nota ini sudah dicatat — tidak dicatat dua kali":
    "This receipt was already recorded — not saved twice.",
  "Belum ada yang bisa dicatat — isi total nota atau cocokkan barangnya dulu":
    "Nothing to record yet — enter the receipt total or match items first.",
  "File belum dipilih — kirim berkas Excel katalog":
    "No file selected — choose a catalog Excel workbook.",
  "Berkas terlalu besar — maksimal 5 MB, coba pisahkan menjadi beberapa berkas":
    "File is too large — max 5 MB; try splitting into smaller workbooks.",
  "Berkas tidak bisa dibaca — pakai template katalog":
    "Could not read the workbook — please use the catalog template.",
  "Jenis otorisasi tidak dikenali": "Authorization type not recognized.",
  // Print queue fallback strings (services/printing.py)
  "printer tidak memastikan slip tercetak": "printer did not confirm the slip was printed",
  "printer melaporkan gagal": "printer reported a failure",
  "belum terkirim ke printer": "not sent to the printer yet",
  "Slip ini tidak bisa diubah sekarang": "This print slip cannot be updated right now.",
  "Slip ini tidak bisa dicetak sekarang": "This print slip cannot be printed right now.",
  "Belum ada print bridge yang melapor untuk printer ini — jalankan bridge di tablet dulu":
    "No print bridge has reported for this printer yet — start the bridge on the tablet first.",
  // Network
  "Tidak bisa terhubung ke server": "Could not connect to the server.",
  "Koneksi terputus": "Connection lost.",
};

const _PREP_EN: Record<string, string> = {
  antre: "queued",
  dimasak: "being prepared",
  siap: "ready",
  selesai: "completed",
  dibatalkan: "cancelled",
  dibayar: "paid",
};

function _rpEn(text: string): string {
  return text.replace(/Rp\s*([\d.]+)/g, (_m, n: string) => `Rp ${n.replace(/\./g, ",")}`);
}

const PATTERN_API_ERRORS: [RegExp, (...m: string[]) => string][] = [
  [
    /^Perangkat ini sudah (?:diputus|tidak dipasangkan).*/i,
    () => "This device is no longer paired — ask the owner for a new POS link.",
  ],
  [
    /^Perangkat ini (?:tidak terdaftar|belum bisa dikenali).*/i,
    () => "This device is not authorized for the till. Use the paired shop tablet or reset pairing in Settings.",
  ],
  [
    /^Shift belum dibuka.*/i,
    () => "Shift is not open yet. Open a shift before taking payments.",
  ],
  [
    /^Terlalu banyak (?:PIN salah|percobaan).*tunggu\s+(\d+)\s+detik/i,
    (_all, secs) => `Too many wrong PIN attempts — wait ${secs} seconds and try again.`,
  ],
  [
    /^Terlalu banyak (?:PIN salah|percobaan).*tunggu\s+(\d+)\s+menit/i,
    (_all, mins) => `Too many wrong PIN attempts — wait ${mins} minute${mins === "1" ? "" : "s"} and try again.`,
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
    /^Stok tidak cukup\s*[—-]\s*(.+?)\s+tersisa\s+([\d.,]+)\s*(.*)$/i,
    (_all, name, left, unit) => `Not enough stock — ${name} has ${left.replace(",", ".")}${unit ? ` ${unit.trim()}` : ""} left.`,
  ],
  [
    /^Stok\s+(.+?)\s+tidak cukup untuk dikirim\s*[—-]\s*tersisa\s+([\d.,]+)\s+setelah pesanan meja lain/i,
    (_all, name, left) => `Not enough stock of ${name} to send — ${left.replace(",", ".")} left after other open tables.`,
  ],
  [
    /^Stok\s+(.+?)\s+tidak cukup.*?(?:tersisa|sisa)\s+([\d.,]+)\s*(.*)$/i,
    (_all, name, left, unit) => `Not enough stock for ${name} (${left.replace(",", ".")}${unit ? ` ${unit.trim()}` : ""} left).`,
  ],
  [
    /^Stok\s+(.+?)\s+sedang habis/i,
    (_all, name) => `${name} is out of stock — remove it or choose another item.`,
  ],
  [
    /^(.+?)\s+sedang tidak tersedia/i,
    (_all, name) => `${name} is currently unavailable — please pick another item.`,
  ],
  [
    /^Pembayaran\s+(Rp\s*[\d.]+)\s+tidak sama dengan total\s+(Rp\s*[\d.]+)/i,
    (_all, paid, total) => `Payment ${_rpEn(paid)} does not match total ${_rpEn(total)}.`,
  ],
  [
    /^Poin tidak cukup\s*[—-]\s*butuh\s+(\d+),\s*tersedia\s+(\d+)/i,
    (_all, need, avail) => `Not enough points — need ${need}, ${avail} available.`,
  ],
  [
    /^Poin tidak cukup\s*[—-]\s*tersedia\s+(\d+)/i,
    (_all, avail) => `Not enough points — ${avail} available.`,
  ],
  [
    /^Meja\s+(.+?)\s+sudah punya tagihan/i,
    (_all, tbl) => `Table ${tbl} already has an open bill — open that bill to add items.`,
  ],
  [
    /^(.+?)\s+sudah dikirim\s*[—-]\s*tidak bisa diubah/i,
    (_all, name) => `${name} was already sent — cancel it with a reason, then add a new line.`,
  ],
  [
    /^Pesanan ini baru saja diubah|^Pesanan berubah.*muat ulang/i,
    () => "This order was updated on another device — refresh and check its items first.",
  ],
  [
    /^Harga berubah sejak dipesan:\s*(.+?)\s*[—-]/i,
    (_all, parts) => `Prices changed since ordered: ${_rpEn(parts)} — update the order and confirm with the customer.`,
  ],
  [
    /^Harga berubah.*/i,
    () => "Prices have changed since this order was created. Refresh to update.",
  ],
  [
    /^Masih ada\s+(\d+)\s+item belum selesai/i,
    (_all, n) => `${n} item${n === "1" ? " is" : "s are"} still unfinished — mark all items done first.`,
  ],
  [
    /^Pesanan ini sudah\s+(\S+)\s+dari perangkat lain/i,
    (_all, st) => `This order is already ${_PREP_EN[st.toLowerCase()] ?? st} from another device — screen updated.`,
  ],
  [
    /^Pesanan sudah\s+(\S+)\s*[—-]\s*item tidak bisa diubah/i,
    (_all, st) => `Order is already ${_PREP_EN[st.toLowerCase()] ?? st} — items can no longer be changed.`,
  ],
  [
    /^Pesanan sudah\s+(\S+)\s*[—-]\s*tidak bisa diubah ke\s+(\S+)/i,
    (_all, cur, want) =>
      `Order is already ${_PREP_EN[cur.toLowerCase()] ?? cur} — cannot change to ${_PREP_EN[want.toLowerCase()] ?? want}.`,
  ],
  [
    /^Tagihan ini sudah\s+(dibayar|dibatalkan)/i,
    (_all, st) => `This bill has already been ${_PREP_EN[st.toLowerCase()] ?? st}.`,
  ],
  [
    /^Transaksi ini\s+(.+?)\s*[—-]\s*tidak bisa dibalik lagi/i,
    (_all, st) => `This transaction is already ${st.includes("batal") ? "voided" : st.includes("kembali") ? "refunded" : st} — cannot be reversed again.`,
  ],
  [
    /^Pilihan\s+'(.+?)'\s+perlu diperiksa lagi/i,
    (_all, grp) => `Please check your "${grp}" selection.`,
  ],
  [
    /^Bahan\s+'(.+?)'\s+belum punya satuan/i,
    (_all, name) => `Ingredient '${name}' has no unit set — configure its unit in the dashboard first.`,
  ],
  [
    /^Gagal membaca nota.*/i,
    () => "Could not read the receipt photo. Try again or enter it manually.",
  ],
  [
    /^Tanggal.*(?:masa depan|setelah hari ini)/i,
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
  [
    /^Impor dibatalkan\s*[—-]\s*(\d+)\s+baris bermasalah, tidak ada yang disimpan\.\s*(.*)$/i,
    (_all, n, rest) => `Import cancelled — ${n} row${n === "1" ? "" : "s"} had issues, nothing saved. ${rest}`,
  ],
  [
    /^Isian belum benar:\s*(.+?)\s*[—-]\s*periksa lagi/i,
    (_all, fields) => `Invalid input: ${fields.replace(" dan lainnya", " and more")} — check and try saving again.`,
  ],
  [
    /^Fitur ini khusus/i,
    () => "You do not have permission to access this feature.",
  ],
];

export function translateApiError(detail: string, lang: Lang = activeLang): string {
  if (lang !== "en" || !detail) return detail;
  const trimmed = detail.trim();
  const normalized = trimmed.replace(/\.$/, "");
  if (EXACT_API_ERRORS[trimmed]) return EXACT_API_ERRORS[trimmed];
  if (EXACT_API_ERRORS[normalized]) return EXACT_API_ERRORS[normalized];
  for (const [re, format] of PATTERN_API_ERRORS) {
    const match = trimmed.match(re);
    if (match) return format(...match);
  }
  return detail;
}
