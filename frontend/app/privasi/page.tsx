import type { Metadata } from "next";
import Link from "next/link";
import { ContactLine, LegalPage, OPERATOR_LEGAL_NAME, Section } from "@/components/LegalPage";

export const metadata: Metadata = {
  title: "Kebijakan privasi · Poernama",
  description: "Data apa yang disimpan sistem Poernama, untuk apa, dan siapa yang memprosesnya.",
};

const PRIVACY_TOC = [
  { id: "data", label: "Data yang disimpan" },
  { id: "tujuan", label: "Untuk apa" },
  { id: "penyedia", label: "Penyedia layanan" },
  { id: "retensi", label: "Masa simpan" },
  { id: "hak", label: "Hak kamu" },
  { id: "kontak", label: "Kontak" },
  { id: "english", label: "English" },
];

export default function PrivacyPage() {
  return (
    <LegalPage title="Kebijakan privasi" current="privasi" toc={PRIVACY_TOC}>
      <p>
        Sistem Poernama adalah perangkat lunak kasir, dapur, menu QR, dashboard, dan asisten WhatsApp
        untuk kafe Poernama, dikelola oleh {OPERATOR_LEGAL_NAME} (usaha perorangan, Balikpapan). Halaman
        ini menjelaskan data apa yang disimpan, untuk apa, dan siapa yang ikut memprosesnya.
      </p>

      <Section id="data" heading="Data yang disimpan">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <strong className="text-[color:var(--ink)]">Pemilik dan staf:</strong> nama, nomor HP, peran, dan PIN. PIN disimpan dalam bentuk
            teracak (hash), tidak pernah sebagai angka aslinya.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Transaksi dan stok:</strong> pesanan, pembayaran, pembatalan, stok, pemasok, dan
            pembukuan usaha.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Pelanggan:</strong> nama dan nomor HP bila pelanggan ikut program poin, beserta
            poinnya.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Tamu yang memesan lewat QR:</strong> nama dan nomor meja yang diisi saat memesan,
            serta nomor HP atau alamat bila diisi untuk pesanan antar.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Pesan WhatsApp pemilik:</strong> pertanyaan yang dikirim ke asisten dan foto nota atau
            faktur yang dikirim untuk dicatat. Foto disimpan agar bisa dicek ulang.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Nomor yang belum terdaftar:</strong> bila nomor lain mengirim pesan, isinya tidak
            disimpan. Nomornya hanya muncul di catatan server sementara, dan dibalas bahwa nomor itu belum
            terdaftar.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Struk lewat WhatsApp:</strong> pelanggan yang meminta struk dengan memindai kode QR dan
            mengirim pesan &ldquo;STRUK&rdquo; ke nomor Poernama memberikan nomor WhatsApp-nya kepada Meta,
            yang mengantar pesan itu dan balasan struknya. Nomor itu tidak disimpan di Poernama (kecuali
            pelanggan memang terdaftar di program poin); yang dicatat hanya bahwa struk itu diminta.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Struk lewat QR:</strong> struk yang dibuka dengan memindai kode QR di kasir tidak memuat
            nama, alamat, atau nomor HP pelanggan, dan tidak meminta data apa pun.
          </li>
        </ul>
      </Section>

      <Section id="tujuan" heading="Untuk apa">
        <p>
          Hanya untuk menjalankan usaha: mencatat penjualan, menyiapkan pesanan, menghitung stok dan
          laporan, dan menjawab pertanyaan pemilik. Data tidak dijual, tidak dipakai untuk iklan, dan
          tidak dibagikan ke pihak lain selain penyedia layanan di bawah.
        </p>
      </Section>

      <Section id="penyedia" heading="Penyedia layanan yang ikut memproses">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <strong className="text-[color:var(--ink)]">Meta (WhatsApp Business Platform):</strong> mengantar pesan antara pemilik dan asisten,
            dan struk yang diminta pelanggan lewat WhatsApp.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Google (Gemini):</strong> membaca pertanyaan dan foto nota yang dikirim pemilik lewat
            WhatsApp, untuk menyusun jawaban atau draf catatan.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Supabase:</strong> basis data dan penyimpanan foto.
          </li>
          <li>
            <strong className="text-[color:var(--ink)]">Railway</strong> dan <strong className="text-[color:var(--ink)]">Vercel:</strong> server dan halaman web sistem ini.
          </li>
        </ul>
      </Section>

      <Section id="retensi" heading="Berapa lama disimpan">
        <p>
          Catatan usaha disimpan selama kafe memakai sistem ini. Kesalahan diperbaiki dengan catatan
          koreksi, bukan dengan menghapus, supaya pembukuan tetap bisa ditelusuri.
        </p>
      </Section>

      <Section id="hak" heading="Hak kamu">
        <p>
          Kamu bisa meminta salinan, perbaikan, atau penghapusan data tentang dirimu. Caranya ada di
          halaman{" "}
          <Link href="/hapus-data" className="font-semibold text-[color:var(--accent)] underline underline-offset-4">
            penghapusan data
          </Link>
          .
        </p>
      </Section>

      <Section id="kontak" heading="Kontak">
        <p>
          Pertanyaan tentang privasi: <ContactLine />.
        </p>
      </Section>

      <aside id="english" className="surface-inset scroll-mt-8 rounded-2xl p-5 text-[13.5px] leading-relaxed" lang="en">
        <p className="font-semibold text-[color:var(--ink)]">English summary</p>
        <p className="ink-soft mt-1.5">
          Poernama is the point-of-sale, kitchen, QR menu, dashboard and WhatsApp assistant
          system for the Poernama café. It stores staff, sales, customer loyalty and guest order details,
          and the owner&apos;s WhatsApp messages and receipt photos, only to run the business. Messages
          pass through Meta; the owner&apos;s questions and photos are read by Google Gemini; data is
          hosted on Supabase, Railway and Vercel. A customer who asks for a receipt on WhatsApp (by scanning
          a QR and sending &ldquo;STRUK&rdquo;) has their number processed by Meta for that message; Poernama does not
          store it. Nothing is sold or used for advertising. Deletion requests: see{" "}
          <Link href="/hapus-data" className="font-semibold text-[color:var(--accent)] underline underline-offset-4">
            /hapus-data
          </Link>
          .
        </p>
      </aside>
    </LegalPage>
  );
}
