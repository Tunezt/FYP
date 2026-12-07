"use client";

import { IconSearch } from "@/components/icons";
import { useLang } from "@/lib/i18n";
import Link from "next/link";

export default function NotFound() {
  const { t } = useLang();
  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <div className="glass-card w-full max-w-md animate-scale-in px-8 py-10 text-center">
        <span className="surface-inset ink-faint mx-auto flex h-12 w-12 items-center justify-center rounded-2xl" style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}>
          <IconSearch className="h-6 w-6" />
        </span>
        <h1 className="mt-4 text-xl font-semibold tracking-[-0.015em]">{t("Halaman ini tidak ada", "Page not found")}</h1>
        <p className="ink-soft mt-2 text-sm">
          {t(
            "Mungkin tautannya salah ketik, atau halamannya sudah pindah.",
            "The link may be mistyped, or this page has moved."
          )}
        </p>
        <Link href="/" className="btn-accent mt-6 inline-flex px-6 py-3 text-sm">
          {t("Kembali ke beranda", "Back to home")}
        </Link>
      </div>
    </main>
  );
}
