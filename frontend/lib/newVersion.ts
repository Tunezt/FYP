"use client";

import { useEffect, useState } from "react";

/** A piece of the page itself could not be fetched: the internet dropped, or
 *  this page is from before the newest version and its files are gone. */
export const isMissingFile = (e: { name?: string; message?: string }) =>
  e.name === "ChunkLoadError" || /loading (css )?chunk|failed to load chunk|dynamically imported module|importing a module script failed/i.test(e.message ?? "");

const KEY = "wp_reloaded_at";
const AGAIN_MS = 60_000;

/** A page that died of a missing file opens itself again as soon as the website
 *  answers. Never before that: without internet a reload leaves the browser's own
 *  error page. Once a minute at most, so a file that stays missing cannot loop.
 *  Says whether it is busy doing so. */
export function useOpenAgain(error: { name?: string; message?: string }): boolean {
  const missing = isMissingFile(error);
  const [given, setGiven] = useState(false);
  useEffect(() => {
    if (!missing) return;
    let last = 0;
    try {
      last = Number(sessionStorage.getItem(KEY) ?? 0);
    } catch {}
    if (Date.now() - last < AGAIN_MS) return setGiven(true);
    let off = false;
    let timer = 0;
    const look = async () => {
      const up = await fetch(window.location.href, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(8000) }).then((r) => r.ok, () => false);
      if (off) return;
      if (!up) return void (timer = window.setTimeout(look, 4000));
      try {
        sessionStorage.setItem(KEY, String(Date.now()));
      } catch {}
      window.location.reload();
    };
    void look();
    return () => {
      off = true;
      window.clearTimeout(timer);
    };
  }, [missing]);
  return missing && !given;
}
