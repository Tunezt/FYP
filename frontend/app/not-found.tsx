"use client";

import { IconSearch } from "@/components/icons";
import { BrandMark } from "@/components/ui";
import { GlassLight } from "@/components/motion";
import { useLang } from "@/lib/i18n";
import Link from "next/link";

export default function NotFound() {
  const { isEn, t } = useLang();
  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <GlassLight />
      <div className="w-full max-w-md animate-fade-up">
        <div className="mb-6 flex justify-center">
          <BrandMark size="sm" showWordmark={!isEn} name={isEn ? "Cafe Hub" : "Poernama"} className={isEn ? "" : "!w-[144px]"} />
        </div>
        <div className="glass-card px-7 py-9 text-center sm:px-9">
          <div className="mx-auto flex w-fit items-center gap-2">
            <span
              className="surface-inset ink-soft flex h-12 w-12 items-center justify-center rounded-2xl"
              style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}
              aria-hidden
            >
              <IconSearch className="h-5 w-5" />
            </span>
          </div>
          <p className="pill-quiet mx-auto mt-4 font-mono text-[11px] tracking-wider">404</p>
          <h1 className="page-title mt-3 !text-[1.5rem]">{t("Halaman ini tidak ada", "Page not found")}</h1>
          <p className="ink-soft mx-auto mt-2 max-w-xs text-sm leading-relaxed">
            {t(
              "Tautannya mungkin salah ketik, sudah kedaluwarsa, atau halamannya sudah pindah.",
              "The link may be mistyped, expired, or this page may have moved."
            )}
          </p>
          <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
            <Link href="/" className="btn-accent px-6 py-3 text-sm">
              {t("Kembali ke beranda", "Back to home")}
            </Link>
            <Link href="/login" className="btn-quiet px-5 py-3 text-sm">
              {t("Halaman masuk", "Sign in")}
            </Link>
          </div>
        </div>
      </div>
    </main>
  );
}
