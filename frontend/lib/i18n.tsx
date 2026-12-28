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
  // The server itself, and a save that arrived twice (siap-putus)
  "Data kafe sedang tidak bisa dibuka. Tunggu sebentar, lalu coba lagi.": "The café's data cannot be opened right now. Wait a moment, then try again.",
  "Ada gangguan di server. Tunggu sebentar, lalu coba lagi.": "Something went wrong on the server. Wait a moment, then try again.",
  "Angkanya terlalu besar untuk disimpan. Periksa lagi, lalu simpan.": "That number is too big to save. Check it, then save again.",
  "Ada isian yang tidak bisa disimpan. Periksa angka dan tulisannya, lalu simpan lagi.": "Something typed here cannot be saved. Check the numbers and the text, then save again.",
  "Yang tadi ternyata sudah tersimpan. Isian yang sekarang belum. Kalau ini memang catatan baru, tekan sekali lagi.":
    "The earlier one was saved after all. What is typed now was not. If this is a new entry, tap once more.",
  "Yang tadi ternyata sudah tersimpan atas nama orang lain. Kalau ini memang catatanmu sendiri, tekan sekali lagi.":
    "The earlier one was saved after all, under somebody else's name. If this is your own entry, tap once more.",
  "Kiriman ini terlambat sampai, jadi tidak dicatat. Tekan sekali lagi kalau masih perlu.":
    "This arrived too late, so it was not recorded. Tap once more if it is still needed.",
  "Penjualan ini tadi sudah tercatat, lalu dibatalkan. Jadi belum lunas. Kalau tetap beli, catat sebagai penjualan baru.":
    "This sale was recorded earlier and then voided, so it is not paid. If they still want it, record it as a new sale.",
  "Penjualan ini tadi sudah tercatat, lalu uangnya dikembalikan. Jadi belum lunas. Kalau tetap beli, catat sebagai penjualan baru.":
    "This sale was recorded earlier and then refunded, so it is not paid. If they still want it, record it as a new sale.",
  "Akun kasir ini sudah dinonaktifkan — masuk dengan nama lain, atau minta pemilik mengaktifkannya lagi":
    "This cashier account was switched off — sign in with another name, or ask the owner to switch it on again.",
  // Auth & PINs
  "PIN salah": "Incorrect PIN.",
  "PIN salah — coba lagi": "Incorrect PIN — try again.",
  "PIN pemilik atau manajer salah": "Incorrect owner or manager PIN.",
  "PIN salah — ketik lagi PIN pemilik atau manajer": "Incorrect PIN — type the owner or manager PIN again.",
  "PIN manajer salah — minta pemilik atau manajer untuk memasukkan PIN-nya":
    "Incorrect manager PIN — ask the owner or manager to enter their PIN.",
  "PIN yang tadi masih dicek — coba sekali lagi": "Still checking the previous PIN — please try once more.",
  "Diskon perlu PIN pemilik atau manajer":"Discounts require an owner or manager PIN.",
  "Diskon perlu PIN manajer — minta pemilik atau manajer memasukkan PIN-nya":
    "Discounts require a manager PIN — ask the owner or manager to enter their PIN.",
  "PIN harus 4 angka": "PIN must be 4 digits.",
  "Harga pesanan ini tidak bisa dihitung — tolong pesan langsung ke kasir ya":
    "This order could not be priced — please order at the counter.",
  "Nomor HP tidak terdaftar": "Phone number is not registered.",
  "Nomor HP atau PIN salah": "Incorrect phone number or PIN.",
  "Nomor atau PIN salah — coba lagi": "Incorrect phone number or PIN — try again.",
  "Kiriman terlalu besar — coba kirim dalam bagian yang lebih kecil": "This is too large to send — try smaller parts.",
  "Isi berkas terlalu besar. Hapus gambar dan sheet yang tidak dipakai, atau pecah jadi beberapa berkas.":
    "The file holds too much. Remove pictures and unused sheets, or split it into several files.",
  "Isi berkas terlalu besar. Pecah jadi beberapa berkas, lalu kirim satu per satu.":
    "The file holds too much. Split it into several files and send them one by one.",
  "Masih membaca berkas lain. Tunggu sebentar, lalu kirim lagi.":
    "Still reading another file. Wait a moment, then send it again.",
  "Angkanya terlalu besar, periksa lagi": "That number is too large — please check it.",
  "Ada tanda yang tidak bisa disimpan, ketik ulang tulisannya":
    "One of the characters cannot be saved — please type the text again.",
  "Lagi dipakai barengan, coba sekali lagi": "Someone else was saving at the same moment — please try once more.",
  "Jumlahnya belum pas, pesan per porsi utuh ya": "Please order whole portions.",
  "Database tidak dapat dihubungi — coba lagi sebentar lagi ya": "Could not reach the database — please try again in a moment.",
  "Nomor ini lagi banyak dicoba dari tempat lain. Masuk dari HP atau laptop yang biasa dipakai, atau lewat Wi-Fi kafe":
    "Too many tries on this number from other places. Sign in on the phone or laptop you usually use, or on the café's Wi-Fi.",
  "Kode salah atau sudah kedaluwarsa — minta kode baru ya": "Incorrect or expired code — request a new one.",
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
  // WhatsApp assistant link
  "Sambungan lama masih ada dan sedang dicoba lagi sendiri": "The old connection still exists and is being retried.",
  "Kodenya belum keluar. Coba lagi sebentar": "No code yet. Try again in a moment.",
  "Server WhatsApp belum menjawab. Coba lagi beberapa menit lagi":
    "The WhatsApp server is not answering yet. Try again in a few minutes.",
  "Kode lewat WhatsApp belum bisa dikirim. Masuk pakai nomor HP dan PIN pemilik, atau coba lagi nanti":
    "The WhatsApp code could not be sent. Sign in with your phone number and owner PIN, or try again later.",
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
  "Pengeluaran tidak ditemukan": "Expense not found.",
  "Pengeluaran ini sudah dibatalkan": "This expense is already cancelled.",
  "Ini catatan pembatalan. Kalau pengeluarannya ternyata benar, catat sekali lagi":
    "This is a cancellation. If the expense was right after all, record it once more.",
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
  "Pesanan ini belum dibayar dan belum dikirim ke dapur": "This order is not paid and was not sent to the kitchen.",
  "Pesanan ini sudah dibatalkan, jangan dibuat lagi": "This order was cancelled, do not make it.",
  "Item ini sudah dibatalkan, jangan dibuat lagi": "This item was cancelled, do not make it.",
  // Said by a server from before "Zona waktu"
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
  // Promos & vouchers (owner dashboard)
  "Nama promo tidak boleh kosong": "Promo name cannot be empty.",
  "Jenis promo tidak dikenali": "Promo type not recognized.",
  "Nilai promo tidak valid (persen 0–100, rupiah lebih dari nol)":
    "Invalid promo value (percent 0–100, amount must be greater than zero).",
  "Barang promo tidak ditemukan": "Promo item not found.",
  "Barang bonus tidak ditemukan": "Bonus item not found.",
  "Jumlah bonus harus lebih dari nol": "Bonus quantity must be greater than zero.",
  "Batas per struk harus lebih dari nol": "Per-receipt limit must be greater than zero.",
  "Syarat promo tidak lengkap atau tidak valid": "Promo conditions are incomplete or invalid.",
  "Kode voucher minimal 3 karakter (huruf, angka, tanda minus)":
    "Voucher code must be at least 3 characters (letters, numbers, hyphen).",
  "Jenis voucher tidak dikenali": "Voucher type not recognized.",
  "Nilai voucher tidak valid (persen 0–100, rupiah lebih dari nol)":
    "Invalid voucher value (percent 0–100, amount must be greater than zero).",
  "Batas potongan harus lebih dari nol": "Discount cap must be greater than zero.",
  "Minimal belanja tidak boleh negatif": "Minimum spend cannot be negative.",
  "Tanggal kedaluwarsa harus setelah tanggal mulai": "Expiry date must be after start date.",
  "Jumlah pemakaian harus lebih dari nol dan tidak kurang dari yang sudah terpakai":
    "Usage limit must be greater than zero and no less than already redeemed.",
  "Jumlah kode harus 1–1000 (satu kode tertentu hanya bisa dibuat satu)":
    "Code count must be 1–1000 (a custom code can only generate one).",
  "Kode voucher ini sudah ada": "This voucher code already exists.",
  // WhatsApp owner numbers & customer validation
  "Nama tidak boleh kosong": "Name cannot be empty.",
  "Nomor ini sudah dipakai untuk asisten WhatsApp": "This number is already registered for the WhatsApp assistant.",
  "Maksimal 10 nomor tambahan": "Maximum 10 additional numbers allowed.",
  "Nomor tidak ditemukan": "Number not found.",
  "Nomor HP tidak valid — pakai 8–15 angka": "Invalid phone number — use 8–15 digits.",
  // Backdated sales & POS receipt choice / order types / pricing / points / cash
  "Penjualan lebih dari 60 hari lalu tidak bisa dicatat di sini — hubungi pengembang":
    "Sales older than 60 days cannot be recorded here — contact support.",
  "Kasir tidak dikenali atau sudah tidak aktif": "Cashier not recognized or no longer active.",
  "Pilihan struk tidak dikenali": "Receipt option not recognized.",
  "Struk hanya untuk transaksi yang sudah dibayar": "Receipts are only available for paid transactions.",
  "Struk lewat WhatsApp belum aktif — pilih Kertas atau QR":
    "WhatsApp receipts are not active yet — choose Paper or QR.",
  "Pesanan antar perlu alamat pengantaran": "Delivery orders require a delivery address.",
  "Pesanan antar perlu nomor HP penerima — isi nomornya atau pilih pelanggan yang punya nomor":
    "Delivery orders require a recipient phone number — enter one or select a customer with a phone number.",
  "Jumlah harus lebih dari nol": "Quantity must be greater than zero.",
  "Harga tidak boleh negatif": "Price cannot be negative.",
  "Diskon baris tidak boleh lebih besar dari harga barisnya": "Line discount cannot exceed the line price.",
  "Diskon tidak boleh lebih besar dari total belanja": "Discount cannot exceed the order total.",
  "Pengaturan pajak / service charge tidak valid — periksa di dashboard":
    "Invalid tax / service charge settings — check Settings in the dashboard.",
  "Pengaturan pembulatan tidak valid — periksa di dashboard":
    "Invalid rounding settings — check Settings in the dashboard.",
  "Pilihan tambahan tidak dikenali atau sudah tidak aktif":
    "Add-on option not recognized or no longer active.",
  "Pilihan tambahan tidak dikenali atau sudah tidak tersedia":
    "Add-on option not recognized or no longer available.",
  "Pesanan ini sudah dibayar di kasir lain": "This order was already paid on another register.",
  "Pesanan ini sudah dibayar dan dikembalikan": "This order was already paid and refunded.",
  "Pesanan ini sudah dibatalkan kasir — tanyakan ke kasir ya":
    "This order was cancelled by the cashier — please check at the counter.",
  "Tulis alasan pembatalan — dapur dan bar perlu tahu kenapa":
    "Enter a cancellation reason so the kitchen and bar know why.",
  "Hanya pesanan makan di sini yang dikirim dulu — pesanan bawa pulang dibayar langsung":
    "Only dine-in orders can be sent first — takeaway orders are paid right away.",
  "Isi nomor meja dulu sebelum mengirim pesanan": "Enter a table number before sending the order.",
  "Tambahan untuk struk yang sudah dibayar langsung dibayar, tidak dikirim dulu":
    "Additions to a paid receipt are charged immediately, not sent as an open tab.",
  "Tidak ada item baru untuk dikirim": "There are no new items to send.",
  "Program poin belum aktif — nyalakan di dashboard": "Points program is not active — enable it in Settings.",
  "Bayar pakai poin perlu pelanggan terdaftar": "Paying with points requires a registered customer.",
  "Nilai poin harus kelipatan nilai satu poin": "Points redemption must be a multiple of one point's value.",
  "Jumlah poin harus lebih dari nol": "Points amount must be greater than zero.",
  "Jenis kas tidak dikenali": "Cash movement type not recognized.",
  "Sumber atau tujuan uang tidak dikenali": "Cash source or destination not recognized.",
  "Jumlah tidak boleh nol atau negatif": "Amount must be greater than zero.",
  "Alasan tidak boleh kosong": "Reason cannot be empty.",
  // Catalog import structural errors
  "Berkas tidak bisa dibaca — pastikan formatnya Excel (.xlsx)":
    "Could not read file — make sure it is an Excel (.xlsx) workbook.",
  "Tidak ada sheet yang dikenali — pakai template katalog (Barang, Varian, Pilihan, Satuan, Konversi, Resep)":
    "No recognized sheets found — use the catalog template (Items, Variants, Modifiers, Units, Conversions, Recipes).",
  "Kolom wajib tidak ditemukan — pakai template katalog agar judul kolomnya cocok":
    "Required columns not found — use the catalog template so column headers match.",
  "Tidak ada baris barang yang bisa dibaca di berkas ini":
    "No usable item rows found in this file.",
  // Print queue & print slip states
  "printer tidak memastikan slip tercetak": "printer did not confirm the slip was printed",
  "printer melaporkan gagal": "printer reported a failure",
  "belum terkirim ke printer": "not sent to the printer yet",
  "tidak keluar lewat cetak browser": "did not print via browser print",
  "Laporan ini untuk percobaan cetak yang sudah lewat atau dari perangkat lain — diabaikan":
    "This report is for an older print attempt or another device — ignored.",
  "Slip ini masih menunggu printer": "This slip is still waiting for the printer.",
  "Slip ini sedang dikirim ke printer — tunggu hasilnya atau cetak ulang":
    "This slip is being sent to the printer — wait for confirmation or reprint.",
  "Slip ini sudah tercetak": "This slip has already been printed.",
  "Slip ini gagal dicetak — coba lagi atau cetak ulang":
    "This slip failed to print — retry or reprint.",
  "Slip ini sudah dibatalkan karena pesanannya dibatalkan":
    "This slip was cancelled because the order was cancelled.",
  "Slip ini tidak bisa diubah sekarang": "This print slip cannot be updated right now.",
  "Slip ini tidak bisa dicetak sekarang": "This print slip cannot be printed right now.",
  "Printer ini belum melapor. Jalankan dulu program printer di tablet":
    "This printer has not reported in. Start the printer app on the tablet first.",
  "Belum ada print bridge yang melapor untuk printer ini — jalankan bridge di tablet dulu":   // an older server
    "This printer has not reported in. Start the printer app on the tablet first.",
  // Network
  "Tidak bisa terhubung ke server": "Could not connect to the server.",
  "Koneksi terputus": "Connection lost.",
};

const _PREP_EN: Record<string, string> = {
  baru: "new",
  "sedang disiapkan": "being prepared",
  "siap diambil": "ready for pickup",
  "sudah diserahkan": "served",
  antre: "queued",
  dimasak: "being prepared",
  siap: "ready",
  selesai: "completed",
  dibatalkan: "cancelled",
  dibayar: "paid",
};

const _VALIDATION_FIELDS_EN: [RegExp, string][] = [
  [/\bZona waktu tidak dikenali\b/gi, "unknown time zone"],
  [/\btimezone\b/gi, "time zone"],
  [/\btambahan harga\b/gi, "extra price"],
  [/\bnama pajak\b/gi, "tax label"],
  [/\bpajak\b/gi, "tax"],
  [/\bongkir\b/gi, "delivery fee"],
  [/\bpembulatan\b/gi, "rounding"],
  [/\bbelanja per poin\b/gi, "spend per point"],
  [/\bnilai poin\b/gi, "point value"],
  [/\bminimal tukar poin\b/gi, "minimum redeem"],
  [/\bnomor telepon\b/gi, "phone number"],
  [/\bulang tahun\b/gi, "birthday"],
  [/\bsyarat promo\b/gi, "promo conditions"],
  [/\bbatas per pesanan\b/gi, "limit per order"],
  [/\bjumlah bonus\b/gi, "bonus quantity"],
  [/\btempat disiapkan\b/gi, "prep station"],
  [/\bjam mulai hari\b/gi, "day start hour"],
  [/\balamat\b/gi, "address"],
  [/\buang diterima hanya untuk tunai dan tidak boleh kurang dari jumlahnya\b/gi, "cash tendered is only for cash payments and cannot be less than the amount"],
  [/\bcatatan di bawah struk\b/gi, "receipt footer"],
  [/\balamat pengantaran\b/gi, "delivery address"],
  [/\bdaftar barang\b/gi, "item list"],
  [/\bjenis pesanan\b/gi, "order type"],
  [/\buang diterima\b/gi, "cash tendered"],
  [/\buang dihitung\b/gi, "counted cash"],
  [/\bkategori menu\b/gi, "menu category"],
  [/\bbatas minimum\b/gi, "min stock"],
  [/\blogo di struk\b/gi, "receipt logo"],
  [/\bPIN manajer\b/gi, "manager PIN"],
  [/\bharga modal\b/gi, "cost price"],
  [/\bharga jual\b/gi, "sell price"],
  [/\bmodal awal\b/gi, "opening float"],
  [/\bnomor meja\b/gi, "table number"],
  [/\bjenis foto\b/gi, "photo format"],
  [/\bnomor HP\b/gi, "phone number"],
  [/\bpembayaran\b/gi, "payments"],
  [/\btanggal\b/gi, "date"],
  [/\bsatuan\b/gi, "unit"],
  [/\bcatatan\b/gi, "notes"],
  [/\bjumlah\b/gi, "quantity"],
  [/\balasan\b/gi, "reason"],
  [/\bkasir\b/gi, "cashier"],
  [/\bwaktu\b/gi, "time"],
  [/\bnilai\b/gi, "value"],
  [/\bjenis\b/gi, "type"],
  [/\bnama\b/gi, "name"],
  [/\bkode\b/gi, "code"],
  [/\bfoto\b/gi, "photo"],
  [/\bstok\b/gi, "stock"],
  [/\bisian\b/gi, "input"],
  [/\bdan lainnya\b/gi, "and more"],
];

function _translateValidationFields(fields: string): string {
  let out = fields;
  for (const [re, rep] of _VALIDATION_FIELDS_EN) {
    out = out.replace(re, rep);
  }
  return out;
}

function _rpEn(text: string): string {
  return text.replace(/Rp\s*([\d.]+)/g, (_m, n: string) => `Rp\u00A0${n.replace(/\./g, ",")}`);
}

const PATTERN_API_ERRORS: [RegExp, (...m: string[]) => string][] = [
  [
    /^Totalnya sekarang (Rp [\d.]+), bukan (Rp [\d.]+) lagi/,
    (_all, now, was) => `The total is now ${_rpEn(now)}, no longer ${_rpEn(was)}: a price or promo just changed. Check it, then press once more.`,
  ],
  [/^Ukuran (.+) ini sudah tidak ada di menu/, (_all, item) => `This size of ${item} is no longer on the menu. Choose another size.`],
  [/^Tambahan (.+) ini sudah tidak ada di menu/, (_all, item) => `This extra of ${item} is no longer on the menu. Choose again.`],
  [/^Pilihan (.+) untuk (.+) terlalu banyak/, (_all, group, item) => `Too many choices of ${group} for ${item}.`],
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
    /^Sheet '(.+)' terlalu besar: ada isi atau format di bawah baris ([\d.]+)\./i,
    (_all, sheet, row) =>
      `Sheet '${sheet}' is too big: there is content or formatting below row ${row.replace(/\./g, ",")}. Delete all rows below the table, save, and send it again.`,
  ],
  [
    /^Sheet '(.+)' terlalu besar: ada isi atau format sampai kolom (\w+)\./i,
    (_all, sheet, col) =>
      `Sheet '${sheet}' is too big: there is content or formatting up to column ${col}. Delete all columns to the right of the table, save, and send it again.`,
  ],
  [
    /^Minimal belanja\s+Rp\s*([\d.,]+)/i,
    (_all, amt) => `Minimum spend is Rp\u00A0${amt.replace(/\./g, ",")}.`,
  ],
  [
    /^Voucher ini berlaku untuk belanja minimal\s+Rp\s*([\d.,]+)/i,
    (_all, amt) => `This voucher requires a minimum spend of Rp\u00A0${amt.replace(/\./g, ",")}.`,
  ],
  [
    /^(.+?) gratis baru saja habis/i,
    (_all, names) => `The free ${names.replace(/ dan /g, " and ")} just sold out — your total stays the same. Check again, then send if you want to go on.`,
  ],
  [
    /^(.+?) gratis sudah tidak berlaku/i,
    (_all, names) => `The free ${names.replace(/ dan /g, " and ")} no longer applies to this order — your total stays the same. Check again, then send if you want to go on.`,
  ],
  [
    /^Total pesananmu berubah: sekarang (−?Rp\s*[\d.]+), tadi (−?Rp\s*\d[\d.]*?)\. /i,
    (_all, now, was) => `Your total changed: it is ${_rpEn(now)} now, it was ${_rpEn(was)}. Check again, then send if you want to go on.`,
  ],
  [
    /^Stok tidak cukup untuk\s+(.+?)\s+[—-]\s+(.+)\s+tersisa\s+([\d.,]+)\s*(.*)$/i,
    (_all, dish, name, left, unit) => `Not enough stock for ${dish} — ${name} has ${left.replace(",", ".")}${unit ? ` ${unit.trim()}` : ""} left.`,
  ],
  [
    /^(.+?)\s+belum bisa dijual\s*[—-]\s*satuan bahannya/i,
    (_all, dish) => `${dish} cannot be sold yet — an ingredient has no unit. Set it on the dashboard.`,
  ],
  [
    /^(.+?)\s+tidak cukup untuk pesanan ini/i,
    (_all, name) => `There is not enough ${name} for this order — take fewer, or pick another item.`,
  ],
  [
    /^Stok tidak cukup\s*[—-]\s*(.+?)\s+tersisa\s+([\d.,]+)\s*(.*)$/i,
    (_all, name, left, unit) => `Not enough stock — ${name} has ${left.replace(",", ".")}${unit ? ` ${unit.trim()}` : ""} left.`,
  ],
  [
    /^Stok\s+(.+?)\s+tidak cukup untuk dikirim\s*[—-]\s*tersisa\s+([\d.,]+)\s*(.*?)\s+setelah pesanan meja lain/i,
    (_all, name, left, unit) => `Not enough stock of ${name} to send — ${left.replace(",", ".")}${unit ? ` ${unit}` : ""} left after other open tables.`,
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
    (_all, parts) => {
      const cleaned = _rpEn(parts)
        .replace(/\bsudah tidak tersedia\b/gi, "is no longer available")
        .replace(/\bdan\s+(\d+)\s+lainnya\b/gi, "and $1 more");
      return `Prices changed since ordered: ${cleaned} — update the order and confirm with the customer.`;
    },
  ],
  [
    /^Harga berubah.*/i,
    () => "Prices have changed since this order was created. Refresh to update.",
  ],
  [
    /^Ukuran\s+(.+?)\s+belum dipilih/i,
    (_all, item) => `Size for ${item} has not been selected — please pick a size first.`,
  ],
  [
    /^Pilihan\s+'(.+?)'\s+wajib diisi/i,
    (_all, grp) => `"${grp}" selection is required.`,
  ],
  [
    /^Pilihan\s+'(.+?)'\s+hanya boleh satu/i,
    (_all, grp) => `Only one option can be selected for "${grp}".`,
  ],
  [
    /^Pilihan\s+'(.+?)'\s+melebihi batas maksimal/i,
    (_all, grp) => `"${grp}" selection exceeds the maximum allowed.`,
  ],
  [
    /^Minimal tukar\s+(\d+)\s+poin/i,
    (_all, n) => `Minimum redemption is ${n} points.`,
  ],
  [
    /^Masih ada\s+(\d+)\s+item belum selesai/i,
    (_all, n) => `${n} item${n === "1" ? " is" : "s are"} still unfinished — mark all items done first.`,
  ],
  [
    /^Pesanan ini sudah\s+(.+?)\s+dari perangkat lain/i,
    (_all, st) => `This order is already ${_PREP_EN[st.toLowerCase()] ?? st} from another device — screen updated.`,
  ],
  [
    /^Pesanan sudah\s+(.+?)\s*[—-]\s*item tidak bisa diubah/i,
    (_all, st) => `Order is already ${_PREP_EN[st.toLowerCase()] ?? st} — items can no longer be changed.`,
  ],
  [
    /^Pesanan sudah\s+(.+?)\s*[—-]\s*tidak bisa diubah ke\s+(.+)$/i,
    (_all, cur, want) =>
      `Order is already ${_PREP_EN[cur.toLowerCase()] ?? cur} — cannot change to ${_PREP_EN[want.toLowerCase()] ?? want}.`,
  ],
  [
    /^Tagihan ini sudah\s+(dibayar|dibatalkan)/i,
    (_all, st) => `This bill has already been ${_PREP_EN[st.toLowerCase()] ?? st}.`,
  ],
  [
    /^Transaksi ini\s+(.+?)\s*[—-]\s*tidak bisa dibalik lagi/i,
    (_all, st) => {
      const low = st.toLowerCase();
      const mapped = low.includes("batal")
        ? "voided"
        : low.includes("kembali")
          ? "refunded"
          : low.includes("terbuka")
            ? "still open"
            : st;
      return `This transaction is ${mapped} — cannot be reversed.`;
    },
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
    /^Impor dibatalkan\s*[—-]\s*(\d+)\s+masalah di\s+(\d+)\s+baris, tidak ada yang disimpan\.\s*(.*)$/i,
    (_all, n, rows, rest) =>
      `Import cancelled — ${n} problem${n === "1" ? "" : "s"} in ${rows} row${rows === "1" ? "" : "s"}, nothing saved. ${rest}`,
  ],
  [
    /^Isian belum benar:\s*(.+?)\s*[—-]\s*periksa lagi/i,
    (_all, fields) => `Invalid input: ${_translateValidationFields(fields)} — check and try saving again.`,
  ],
  [
    /^Sudah diubah di layar lain: (.+)\. Tekan Simpan sekali lagi/i,
    // The numbers as this screen writes them: "Rp17.000" is "Rp 17,000", "10,5%" is "10.5%".
    (_all, fields) =>
      `Already changed on another screen: ${_rpEn(_translateValidationFields(fields).replace(/ sekarang kosong/g, " is now empty").replace(/ sekarang /g, " is now ").replace(/(\d),(?=\d)/g, "$1."))}. Tap Save once more if you still want to use what you typed.`,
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
