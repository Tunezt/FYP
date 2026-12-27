"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { IconAlert, IconRefresh } from "@/components/icons";
import { BrandMark, Landscape } from "@/components/ui";
import { useLang } from "@/lib/i18n";
import { useOpenAgain } from "@/lib/newVersion";

export default function GlobalRouteError({ error }: { error: Error & { digest?: string } }) {
  const opening = useOpenAgain(error);
  const { isEn, t } = useLang();
  const path = usePathname() ?? "";
  // A guest and the staff have no home page here: only the owner's side does.
  const guest = /^\/(menu|struk)(\/|$)/.test(path);
  const staff = /^\/(kasir|pos|kitchen)(\/|$)/.test(path);
  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <Landscape />
      <div className="w-full max-w-md animate-fade-up">
        <div className="mb-6 flex justify-center">
          <BrandMark size="sm" showWordmark={!isEn} name={isEn ? "Cafe Hub" : "Poernama"} className={isEn ? "" : "!w-[144px]"} />
        </div>
        <div className="glass-card px-7 py-9 text-center sm:px-9" role="alert">
          <span
            className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl"
            style={{ background: "var(--bad-fill)", color: "var(--on-bad)" }}
            aria-hidden
          >
            <IconAlert className="h-6 w-6" />
          </span>
          <h1 className="page-title mx-auto mt-4 !text-[1.5rem]">
            {t("Terjadi kendala saat membuka halaman", "Something went wrong")}
          </h1>
          <p className="ink-soft mx-auto mt-2 max-w-xs text-sm leading-relaxed [text-wrap:balance]">
            {opening
              ? t("Halaman ini dibuka lagi otomatis begitu internetnya nyambung. Pesanan yang sudah tersimpan tetap aman.", "This page opens again by itself once the internet is back. Saved work is safe.")
              : guest
              ? t("Coba lagi sebentar. Kalau masih gagal, tanya ke kasir.", "Try again in a moment. If it still fails, ask at the counter.")
              : staff
                ? t("Pesanan yang sudah tersimpan tetap aman. Coba lagi.", "Saved orders are safe. Try again.")
                : t(
                    "Data usahamu tetap aman. Coba muat ulang halaman ini atau kembali ke beranda.",
                    "Your business data is safe. Try reloading this page or return to the home screen."
                  )}
          </p>
          <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
            <button type="button" onClick={() => window.location.reload()} className="btn-accent px-6 py-3 text-sm">
              <IconRefresh className="h-4 w-4" />
              {t("Coba lagi", "Try again")}
            </button>
            {!guest && !staff && (
              <Link href="/" className="btn-quiet px-5 py-3 text-sm">
                {t("Kembali ke beranda", "Back to home")}
              </Link>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
