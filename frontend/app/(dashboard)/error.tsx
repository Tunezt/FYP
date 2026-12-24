"use client";

import Link from "next/link";
import { IconAlert, IconRefresh } from "@/components/icons";
import { Glass } from "@/components/ui";
import { useLang } from "@/lib/i18n";

export default function DashboardError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { t } = useLang();
  return (
    <div className="animate-fade-up py-6">
      <Glass className="mx-auto max-w-xl px-7 py-10 text-center sm:px-10" role="alert">
        <span
          className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl"
          style={{ background: "var(--bad-fill)", color: "var(--on-bad)" }}
          aria-hidden
        >
          <IconAlert className="h-6 w-6" />
        </span>
        <h1 className="page-title mx-auto mt-4 !text-[1.5rem]">
          {t("Halaman ini belum bisa ditampilkan", "Could not display this page")}
        </h1>
        <p className="ink-soft mx-auto mt-2 max-w-sm text-sm leading-relaxed [text-wrap:balance]">
          {t(
            "Data usahamu tetap aman. Coba muat ulang bagian ini, atau kembali ke Ringkasan.",
            "Your business data is safe. Try reloading this view or head back to Overview."
          )}
        </p>
        <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
          <button type="button" onClick={reset} className="btn-accent px-6 py-3 text-sm">
            <IconRefresh className="h-4 w-4" />
            {t("Coba lagi", "Try again")}
          </button>
          <Link href="/overview" className="btn-quiet px-5 py-3 text-sm">
            {t("Ke Ringkasan", "Go to Overview")}
          </Link>
        </div>
      </Glass>
    </div>
  );
}
