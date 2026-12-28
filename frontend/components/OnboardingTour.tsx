"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconClose } from "@/components/icons";
import { holdTaps, type Spot } from "@/components/taps";
import { useOwnerMutation } from "@/lib/hooks";
import { useLang } from "@/lib/i18n";

type Step = { target: string; title: string; text: string };

const STEPS_ID: Step[] = [
  {
    target: "today",
    title: "Angka hari ini",
    text: "Penjualan hari ini, langsung dari layar kasir. Grafik di bawahnya menunjukkan 7 hari terakhir, jadi trennya langsung kelihatan.",
  },
  {
    target: "month",
    title: "Untung bulan ini",
    text: "Semua penjualan dikurangi pengeluaran yang tercatat. Makin rajin foto nota ke WhatsApp, makin akurat angkanya.",
  },
  {
    target: "attention",
    title: "Perlu perhatian",
    text: "Sistem menghitung stok yang mau habis dan kejadian tidak biasa — otomatis, tiap malam. Yang penting juga dikirim ke WhatsApp kamu.",
  },
  {
    target: "nav",
    title: "Menu lainnya",
    text: "Riwayat penjualan, stok, keuangan, dan pengaturan staf/kasir ada di sini. Untuk cek harian, cukup tanya lewat WhatsApp.",
  },
];
const STEPS_EN: Step[] = [
  {
    target: "today",
    title: "Today's numbers",
    text: "Today's sales straight from the POS till. The chart below shows the last 7 days, so the trend is visible at a glance.",
  },
  {
    target: "month",
    title: "Profit this month",
    text: "Total sales minus recorded expenses. The more supplier receipts you photograph on WhatsApp, the more accurate this figure becomes.",
  },
  {
    target: "attention",
    title: "Needs attention",
    text: "The system checks low stock and unusual trends automatically every night, and sends high-priority alerts to your WhatsApp.",
  },
  {
    target: "nav",
    title: "More sections",
    text: "Sales history, inventory, finances, and staff/POS settings live here — though day-to-day updates work straight from WhatsApp.",
  },
];

/** The marked element that is on screen: the menu exists twice (side and
 * phone), and only one of them is drawn. */
function find(target: string): HTMLElement | null {
  return (
    Array.from(document.querySelectorAll<HTMLElement>(`[data-tour="${target}"]`)).find(
      (el) => el.getClientRects().length > 0
    ) ?? null
  );
}

/** Runs `then` once the first marked element is drawn, so the light has
 * something to fall on. Gives up waiting after eight seconds and runs anyway. */
function whenDrawn(then: () => void): () => void {
  const from = performance.now();
  let timer = window.setTimeout(function look() {
    if (find("today") || performance.now() - from > 8000) then();
    else timer = window.setTimeout(look, 120);
  }, 600);
  return () => window.clearTimeout(timer);
}

/** First-run spotlight tour. Opens once, when
 * businesses.onboarding_completed_at is null; marks completion server-side when
 * the owner finishes or dismisses it, so it never nags twice. Adding #tur to
 * the address opens it again. */
export function OnboardingTour({ enabled }: { enabled: boolean }) {
  const { isEn, t } = useLang();
  const mutate = useOwnerMutation();
  const steps = isEn ? STEPS_EN : STEPS_ID;
  const [step, setStep] = useState<number | null>(null);
  const started = useRef(false);
  const first = useRef(false);
  const spot = useRef<HTMLDivElement>(null);
  const note = useRef<HTMLElement>(null);
  const go = useRef<HTMLButtonElement>(null);
  const tapped = useRef<Spot | null>(null);
  const open = step !== null;

  useEffect(() => {
    if (!enabled || started.current) return;
    started.current = true;
    first.current = true;
    // Let the data render first so the highlighted elements have real content.
    return whenDrawn(() => setStep(0));
  }, [enabled]);

  useEffect(() => {
    let cancel = () => {};
    const read = () => {
      cancel();
      if (window.location.hash === "#tur") cancel = whenDrawn(() => setStep(0));
    };
    read();
    window.addEventListener("hashchange", read);
    return () => {
      cancel();
      window.removeEventListener("hashchange", read);
    };
  }, []);

  const end = useCallback(() => {
    setStep(null);
    if (first.current) {
      first.current = false;
      void mutate("/api/business/complete-onboarding").catch(() => {});
    }
    if (window.location.hash === "#tur") history.replaceState(null, "", window.location.pathname);
  }, [mutate]);

  const place = useCallback(() => {
    if (step === null || !spot.current || !note.current) return;
    const el = find(steps[step].target);
    const box = note.current;
    const w = window.innerWidth;
    const h = window.innerHeight;
    // Nothing to point at (its data is still loading): the note stands alone.
    const r = el?.getBoundingClientRect() ?? new DOMRect(w / 2, h / 2 - box.offsetHeight / 2, 0, 0);
    Object.assign(spot.current.style, {
      left: `${r.left - 6}px`,
      top: `${r.top - 6}px`,
      width: `${r.width + 12}px`,
      height: `${r.height + 12}px`,
    });
    // A tall column at the left (the side menu) is explained from beside it.
    const beside = r.height > h / 2 && r.right + box.offsetWidth + 34 < w;
    if (beside) {
      box.dataset.side = "right";
      box.style.top = `${Math.max(10, r.top)}px`;
      box.style.left = `${r.right + 24}px`;
      return;
    }
    const above = r.bottom + box.offsetHeight + 22 > h && r.top > box.offsetHeight + 22;
    box.dataset.side = above ? "above" : "below";
    box.style.top = `${Math.max(10, Math.min(h - box.offsetHeight - 10, above ? r.top - box.offsetHeight - 15 : r.bottom + 15))}px`;
    box.style.left = `${Math.max(10, Math.min(w - box.offsetWidth - 10, r.left - 5))}px`;
  }, [step, steps]);

  useLayoutEffect(() => {
    if (step === null) return;
    const el = find(steps[step].target);
    const r = el?.getBoundingClientRect();
    if (el && r && (r.bottom > window.innerHeight - 16 || r.top < 16) && getComputedStyle(el).position !== "fixed") {
      el.scrollIntoView({ behavior: "instant", block: step < 2 ? "start" : "center" });
    }
    place();
    go.current?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { passive: true });
    // Figures that land late move the panes: the light moves with them.
    const page = document.querySelector(".owner-main");
    const grown = new ResizeObserver(place);
    if (page) grown.observe(page);
    if (el) grown.observe(el);
    return () => {
      grown.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place);
    };
  }, [step, steps, place]);

  // "Next" often stays under the finger: a quick second tap may not skip a card.
  useLayoutEffect(() => {
    const at = tapped.current;
    tapped.current = null;
    return step !== null && at ? holdTaps(window, at, 700) : undefined;
  }, [step]);

  // The page behind waits, out of reach of Tab and of screen readers.
  useEffect(() => {
    if (!open) return;
    const page = document.querySelector<HTMLElement>(".owner");
    if (page) page.inert = true;
    return () => {
      if (page) page.inert = false;
    };
  }, [open]);

  useEffect(() => {
    if (step === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") end();
      if (e.key === "ArrowLeft") setStep(Math.max(0, step - 1));
      if (e.key === "ArrowRight") {
        if (step === steps.length - 1) end();
        else setStep(step + 1);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [step, steps.length, end]);

  if (step === null) return null;
  const last = step === steps.length - 1;
  return createPortal(
    <div className="tour" onClick={(e) => e.target === e.currentTarget && end()}>
        <div className="tour-spot" ref={spot} />
        <section className="tour-note" ref={note} role="dialog" aria-modal="true" aria-labelledby="tour-title">
          <div className="flex items-center justify-between gap-2">
            <h2 id="tour-title" className="section-title">
              {steps[step].title}
            </h2>
            <button type="button" className="tour-close" onClick={end} aria-label={t("Tutup", "Close")}>
              <IconClose />
            </button>
          </div>
          <p>{steps[step].text}</p>
          <div className="tour-controls">
            <small>
              {step + 1} / {steps.length}
            </small>
            <button type="button" onClick={() => setStep(step - 1)} disabled={step === 0}>
              {t("Kembali", "Back")}
            </button>
            <button type="button" className="go" ref={go} onClick={(e) => {
                if (last) return end();
                tapped.current = e.detail > 0 ? { x: e.clientX, y: e.clientY } : null;
                setStep(step + 1);
              }}
            >
              {last ? t("Selesai", "Done") : t("Lanjut", "Next")}
            </button>
          </div>
        </section>
    </div>,
    document.body
  );
}
