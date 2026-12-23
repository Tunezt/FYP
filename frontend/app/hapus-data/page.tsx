import type { Metadata } from "next";
import Link from "next/link";
import { ContactLine, LegalPage, Section } from "@/components/LegalPage";

export const metadata: Metadata = {
  title: "Penghapusan data · Poernama",
  description: "Cara meminta data kamu dihapus dari sistem Poernama.",
};

export default function DataDeletionPage() {
  return (
    <LegalPage title="Penghapusan data" current="hapus-data">
      <p>
        Kamu bisa meminta data tentang dirimu dihapus dari sistem Poernama. Ini berlaku untuk pelanggan,
        tamu yang memesan lewat QR, staf, dan siapa pun yang pernah mengirim pesan WhatsApp ke nomor
        Poernama.
      </p>

      <dl className="surface-inset grid grid-cols-1 divide-y divide-[color:var(--hairline)] rounded-2xl text-sm sm:grid-cols-2 sm:divide-x sm:divide-y-0">
        <div className="px-4 py-3.5">
          <dt className="ink-faint text-xs font-medium">Waktu proses</dt>
          <dd className="mt-0.5 font-semibold text-[color:var(--ink)]">Maksimal 30 hari setelah konfirmasi</dd>
        </div>
        <div className="px-4 py-3.5">
          <dt className="ink-faint text-xs font-medium">Catatan pembukuan</dt>
          <dd className="mt-0.5 font-semibold text-[color:var(--ink)]">Tetap tersimpan tanpa nama atau nomor HP</dd>
        </div>
      </dl>

      <Section id="cara" heading="Cara meminta">
        <ol className="surface-inset divide-y divide-[color:var(--hairline)] rounded-2xl text-[14.5px]">
          <li className="flex items-start gap-3.5 px-4 py-3.5">
            <span className="icon-seat h-7 w-7 text-xs font-semibold tabular-nums">1</span>
            <p className="pt-0.5 text-[color:var(--ink)]">
              Kirim permintaan <ContactLine />.
            </p>
          </li>
          <li className="flex items-start gap-3.5 px-4 py-3.5">
            <span className="icon-seat h-7 w-7 text-xs font-semibold tabular-nums">2</span>
            <p className="pt-0.5 text-[color:var(--ink)]">
              Sebutkan nama dan nomor HP yang kamu pakai, supaya datanya bisa ditemukan.
            </p>
          </li>
          <li className="flex items-start gap-3.5 px-4 py-3.5">
            <span className="icon-seat h-7 w-7 text-xs font-semibold tabular-nums">3</span>
            <p className="pt-0.5 text-[color:var(--ink)]">
              Kami mengonfirmasi bahwa nomor itu memang milikmu sebelum menghapus apa pun.
            </p>
          </li>
        </ol>
      </Section>

      <Section id="dihapus" heading="Yang dihapus">
        <p>
          Nama, nomor HP, alamat, poin pelanggan, dan pesan WhatsApp beserta fotonya, paling lambat 30
          hari setelah permintaan dikonfirmasi.
        </p>
      </Section>

      <Section id="disimpan" heading="Yang tetap disimpan">
        <p>
          Angka transaksinya (apa yang terjual, kapan, dan berapa) tetap ada di pembukuan kafe, tetapi
          tidak lagi terhubung ke nama atau nomormu. Pembukuan usaha memang harus lengkap.
        </p>
      </Section>

      <p className="ink-soft hairline-t pt-5 text-sm">
        Detail data yang disimpan ada di{" "}
        <Link href="/privasi" className="font-semibold text-[color:var(--accent)] underline underline-offset-4">
          kebijakan privasi
        </Link>
        .
      </p>

      <aside className="surface-inset rounded-2xl p-5 text-[13.5px] leading-relaxed" lang="en">
        <p className="font-semibold text-[color:var(--ink)]">English summary</p>
        <p className="ink-soft mt-1.5">
          To have your data deleted, contact Poernama as above with the name and phone number
          you used. After confirming the number is yours, your name, phone number, address, loyalty points
          and WhatsApp messages with their photos are deleted within 30 days. Transaction amounts stay in
          the café&apos;s books, no longer linked to you.
        </p>
      </aside>
    </LegalPage>
  );
}
