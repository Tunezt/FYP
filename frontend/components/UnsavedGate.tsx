"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { freeTaps } from "@/components/taps";
import { Sheet } from "@/components/ui";
import { getOwnerToken, whenAt } from "@/lib/api";
import { useLang } from "@/lib/i18n";
import { personOf, waiting } from "@/lib/once";
import { nameOf, silent } from "@/lib/saves";
import { hasUnsaved, onUnsavedChange, setGate, topWindow } from "@/lib/unsaved";

/** The one question before something typed is thrown away. It hears the ways
 *  out of a page: a link in the app, the back button, and a reload or a closed
 *  tab (there the browser asks, in its own words). */
export function UnsavedGate() {
  const { t } = useLang();
  const router = useRouter();
  const [leave, setLeave] = useState<{ then: () => void } | null>(null);
  // Pressed, but no answer came: it may be stored, so "not saved" would be a guess.
  const unsure = leave !== null ? waiting(personOf(getOwnerToken() ?? "")).filter((m) => !silent(m.key)) : [];
  const names = (en: boolean) => unsure.map((m) => `${nameOf(m, en)} ${en ? "at" : "pukul"} ${whenAt(new Date(m.at).toISOString())}`).join(en ? " and " : " dan ");
  const asking = useRef(false);
  asking.current = leave !== null;
  /** Is this step of the history the spare one? Is a step back our own? */
  const here = useRef(false);
  const leaving = useRef(false);
  const pathname = usePathname();
  useEffect(() => {
    here.current = Boolean(history.state?.spareStep);
  }, [pathname]);

  useEffect(() => {
    setGate((then) => {
      if (!asking.current) setLeave({ then });
    });
    return () => setGate(null);
  }, []);

  useEffect(() => {
    const reload = (e: BeforeUnloadEvent) => {
      if (hasUnsaved() && !leaving.current) e.preventDefault();
    };
    const link = (e: MouseEvent) => {
      if (!hasUnsaved() || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.origin !== location.origin || a.pathname === location.pathname) return;
      e.preventDefault();
      e.stopPropagation();
      const to = a.pathname + a.search + a.hash;
      setLeave({ then: () => router.push(to) });
    };
    // The back button cannot be refused, so a spare step of this same page is
    // laid on top while something is being filled in or a window is open: going
    // back lands on the page itself, and the question follows or the window
    // closes. A spare step nobody needs any more is walked over.
    const onSpare = () => Boolean(history.state?.spareStep);
    const needed = () => hasUnsaved() || topWindow() !== undefined;
    const lay = () => {
      if (!needed() || onSpare()) return;
      history.pushState({ ...history.state, spareStep: true }, "", location.href);
      here.current = true;
    };
    const back = () => {
      const was = here.current;
      here.current = onSpare();
      if (leaving.current) {
        leaving.current = false;
        return;
      }
      if (was === here.current) return;
      if (!was || !needed()) {
        leaving.current = true;
        history.back();
        return;
      }
      lay();
      freeTaps(); // "Discard" may sit right where "Keep editing" was just tapped
      const close = topWindow();
      if (close) return close(); // asks by itself when something in it is not saved
      setLeave({
        then: () => {
          leaving.current = true;
          history.go(-2);
          // No page before this one: we are still here, so it guards again.
          window.setTimeout(() => (leaving.current = false), 1000);
        },
      });
    };
    lay();
    const stop = onUnsavedChange(lay);
    window.addEventListener("beforeunload", reload);
    window.addEventListener("click", link, true);
    window.addEventListener("popstate", back);
    return () => {
      stop();
      window.removeEventListener("beforeunload", reload);
      window.removeEventListener("click", link, true);
      window.removeEventListener("popstate", back);
    };
  }, [router]);

  return (
    <Sheet
      open={leave !== null}
      onClose={() => setLeave(null)}
      title={unsure.length ? t("Tutup formulir ini?", "Close this form?") : t("Tutup tanpa menyimpan?", "Close without saving?")}
      footer={
        <div className="flex flex-col gap-2 sm:flex-row-reverse">
          <button type="button" autoFocus onClick={() => setLeave(null)} className="btn-accent flex-1 py-3">
            {t("Lanjut mengisi", "Keep editing")}
          </button>
          <button
            type="button"
            onClick={() => {
              const go = leave?.then;
              setLeave(null);
              if (go) window.setTimeout(go); // once this one has let go of the page
            }}
            className="btn-quiet flex-1 px-4 py-3 hover:!text-[color:var(--bad)]"
          >
            {t("Tutup saja", unsure.length ? "Close anyway" : "Discard")}
          </button>
        </div>
      }
    >
      <p className="ink-soft pb-1 text-sm leading-relaxed">
        {unsure.length > 0 &&
          t(
            `${names(false)} belum pasti tersimpan. Kalau ditutup, halaman ini mengecek sendiri dan memberi tahu hasilnya. `,
            `${names(true)} may not have been saved. If you close this, the page checks by itself and tells you. `
          )}
        {unsure.some((m) => m.here)
          ? t("Yang diubah sesudah itu akan hilang.", "Anything changed after that will be lost.")
          : t("Yang baru kamu isi belum disimpan, jadi akan hilang.", "What you just filled in has not been saved and will be lost.")}
      </p>
    </Sheet>
  );
}
