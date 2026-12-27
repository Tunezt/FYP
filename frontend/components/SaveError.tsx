"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, NoAnswer } from "@/lib/api";
import { useLang } from "@/lib/i18n";

/** What the server says only counts when it wrote it for a person. A bare
 *  "Service Unavailable", a raw validation list and the browser's own
 *  "Failed to fetch" all fall back to our words. */
const RAW = /^\s*$|^[[{]|^(internal server error|bad gateway|service unavailable|gateway time-?out|not found|method not allowed|unprocessable (entity|content))$/i;

/** The server itself broke, so nothing the person typed is to blame. */
export const serverBroke = (e: unknown) => e instanceof ApiError && e.status >= 500;

export function useSaveErrorText() {
  const { t } = useLang();
  return useCallback(
    (e: unknown, fallback?: string) =>
      e instanceof ApiError && !RAW.test(e.detail)
        ? e.detail
        : e instanceof NoAnswer
        ? e.message
        : fallback ?? t("Gagal menyimpan. Coba lagi.", "Could not save. Try again."),
    [t]
  );
}

/** The red line beside the button that was pressed. Nothing at all when it went
 *  well. If it would open under the phone's menu bar or below the fold, the page
 *  moves just enough to show it. `row`: a line of its own under a wrapping row,
 *  at the right on wide screens, where the row's buttons are. */
export function SaveError({ text, className = "", row = false }: { text: string | null; className?: string; row?: boolean }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const el = line.current;
    if (!text || !el) return;
    // Room for the fade above a sheet's buttons, or for the bars on a phone.
    el.style.scrollMargin = el.closest('[role="dialog"]') ? "0 0 28px" : "88px 0 164px";
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "nearest", behavior: calm ? "auto" : "smooth" });
  }, [text]);
  if (!text) return null;
  const said = (
    <p ref={line} className={`notice notice-bad text-left ${row ? "sm:ml-auto sm:w-fit" : className}`} role="alert">
      {text}
    </p>
  );
  return row ? <div className={`w-full ${className}`}>{said}</div> : said;
}

/** For buttons that save the moment they are pressed. It remembers which one
 *  was pressed, so the red line lands beside that one and nowhere else. */
export function usePressSave() {
  const errorText = useSaveErrorText();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; text: string } | null>(null);
  const press = useCallback(
    async (id: string, work: () => Promise<unknown>, fallback?: string) => {
      setBusy(id);
      setFailed(null);
      try {
        await work();
      } catch (e) {
        setFailed({ id, text: errorText(e, fallback) });
      } finally {
        setBusy(null);
      }
    },
    [errorText]
  );
  const clear = useCallback(() => setFailed(null), []);
  return { busy, press, clear, errorOf: (id: string) => (failed?.id === id ? failed.text : null) };
}
