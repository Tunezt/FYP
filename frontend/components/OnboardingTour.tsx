"use client";

import { useEffect, useRef } from "react";
import { driver } from "driver.js";
import "driver.js/dist/driver.css";
import { useOwnerMutation } from "@/lib/hooks";
import { useLang } from "@/lib/i18n";

/** First-run spotlight tour (driver.js). Fires once, when
 * businesses.onboarding_completed_at is null; marks completion server-side when
 * the owner finishes or dismisses it, so it never nags twice. */
export function OnboardingTour({ enabled }: { enabled: boolean }) {
  const { isEn } = useLang();
  const mutate = useOwnerMutation();
  const started = useRef(false);

  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;

    const complete = () => void mutate("/api/business/complete-onboarding").catch(() => {});

    const tour = driver({
      showProgress: true,
      progressText: "{{current}} / {{total}}",
      nextBtnText: isEn ? "Next" : "Lanjut",
      prevBtnText: isEn ? "Back" : "Kembali",
      doneBtnText: isEn ? "Done" : "Selesai",
      overlayOpacity: 0.55,
      stagePadding: 8,
      stageRadius: 24,
      onDestroyed: complete,
      steps: isEn
        ? [
            {
              element: "[data-tour='today']",
              popover: {
                title: "Today's numbers",
                description:
                  "Today's sales straight from the POS till. The chart shows the last 30 days so the trend is visible at a glance.",
              },
            },
            {
              element: "[data-tour='month']",
              popover: {
                title: "Profit this month",
                description:
                  "Total sales minus recorded expenses. The more supplier receipts you photograph on WhatsApp, the more accurate this figure becomes.",
              },
            },
            {
              element: "[data-tour='attention']",
              popover: {
                title: "Needs attention",
                description:
                  "The system checks low stock and unusual trends automatically every night, and sends high-priority alerts to your WhatsApp.",
              },
            },
            {
              element: "[data-tour='nav']",
              popover: {
                title: "More sections",
                description:
                  "Sales history, inventory, finances, and staff/POS settings live here — though day-to-day updates work straight from WhatsApp.",
              },
            },
          ]
        : [
            {
              element: "[data-tour='today']",
              popover: {
                title: "Angka hari ini",
                description:
                  "Penjualan hari ini, langsung dari layar kasir. Grafiknya menunjukkan 30 hari terakhir — sekali lirik langsung kelihatan tren.",
              },
            },
            {
              element: "[data-tour='month']",
              popover: {
                title: "Untung bulan ini",
                description:
                  "Semua penjualan dikurangi pengeluaran yang tercatat. Makin rajin foto nota ke WhatsApp, makin akurat angkanya.",
              },
            },
            {
              element: "[data-tour='attention']",
              popover: {
                title: "Perlu perhatian",
                description:
                  "Sistem menghitung stok yang mau habis dan kejadian tidak biasa — otomatis, tiap malam. Yang penting juga dikirim ke WhatsApp kamu.",
              },
            },
            {
              element: "[data-tour='nav']",
              popover: {
                title: "Menu lainnya",
                description:
                  "Riwayat penjualan, stok, keuangan, dan pengaturan staf/kasir ada di sini. Sehari-hari, tanya dan catat langsung lewat WhatsApp juga bisa.",
              },
            },
          ],
    });

    // Let the data render first so the highlighted elements have real content.
    const timer = setTimeout(() => tour.drive(), 600);
    return () => {
      clearTimeout(timer);
      tour.destroy();
    };
  }, [enabled, isEn, mutate]);

  return null;
}
