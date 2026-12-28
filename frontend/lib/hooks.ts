"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiError, getOwnerToken, LOOK_AGAIN, OWNER_TOKEN_KEY, sayFailure } from "@/lib/api";
import { demoData, isDemo } from "@/lib/demo";
import { getActiveLang } from "@/lib/i18n";
import { hasUnsaved } from "@/lib/unsaved";

/** The owner's login ended. With nothing half typed: to the login page. With a
 *  form open the page stays, because leaving would throw it away; a login in
 *  another tab counts here too, so Simpan then simply works. */
function loginEnded(router: { replace: (to: string) => void }, to: string, typed = hasUnsaved()): string {
  if (!typed) {
    localStorage.removeItem(OWNER_TOKEN_KEY);
    router.replace(to);
  }
  return getActiveLang() === "en"
    ? "Your login has ended. Open the login page in a new tab and sign in, then come back here and save again. What you typed stays."
    : "Sesi masuk sudah berakhir. Buka halaman masuk di tab baru dan masuk lagi, lalu kembali ke sini dan simpan lagi. Isianmu tetap ada.";
}

/** Owner-scoped GET with auth redirect. Multiple hooks on one page fetch in
 * parallel (each fires its own request immediately on mount — no waterfall). */
export function useOwnerData<T>(path: string | null) {
  const router = useRouter();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  /** What `data` answers: another path than asked for, and it may not stand in for it. */
  const shown = useRef<string | null>(null);

  const load = useCallback(() => {
    if (!path) return;
    if (isDemo()) {
      // Short-circuit before any request: demo mode never touches the API.
      const fixture = demoData(path);
      const en = getActiveLang() === "en";
      setData(fixture as T);
      setError(
        fixture === null
          ? en
            ? "Demo mode: sample data is not available here yet"
            : "Mode demo: data contoh belum tersedia di sini"
          : null
      );
      setLoading(false);
      return;
    }
    const token = getOwnerToken();
    if (!token) {
      router.replace("/login");
      return;
    }
    const current = ++generation.current;
    setLoading(true);
    api<T>(path, { token })
      .then((result) => {
        if (generation.current === current) {
          setData(result);
          shown.current = path;
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (generation.current !== current) return;
        if (shown.current !== path) setData(null);
        if (e instanceof ApiError && e.status === 401) {
          setError(loginEnded(router, "/login?expired=1"));
          return;
        }
        setError(sayFailure(e, getActiveLang() === "en" ? "Failed to load data" : "Gagal memuat data"));
      })
      .finally(() => {
        if (generation.current === current) setLoading(false);
      });
  }, [path, router]);

  useEffect(load, [load]);
  useEffect(() => {
    window.addEventListener(LOOK_AGAIN, load);
    return () => window.removeEventListener(LOOK_AGAIN, load);
  }, [load]);

  /** Show what a save just answered. An older answer still on its way is dropped. */
  const put = useCallback((value: T) => {
    generation.current++;
    setData(value);
    shown.current = path;
    setError(null);
    setLoading(false);
  }, [path]);

  return { data, error, loading, reload: load, put };
}

export function useOwnerMutation() {
  const router = useRouter();
  return useCallback(
    async <T,>(path: string, body?: unknown, method?: string): Promise<T> => {
      if (isDemo()) {
        // Accept-and-discard: the UI flow completes, fixtures stay unchanged.
        return {} as T;
      }
      const typed = hasUnsaved(); // asked now: a sheet that is saving no longer counts as half typed
      const token = getOwnerToken();
      if (!token) throw new ApiError(401, loginEnded(router, "/login", typed));
      try {
        return await api<T>(path, { token, body, method: method ?? "POST" });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) throw new ApiError(401, loginEnded(router, "/login?expired=1", typed));
        throw e;
      }
    },
    [router]
  );
}

/** For a form that can be closed while its save is on its way: `opened` each
 *  time it opens, `press` at the press. What `press` gives says later whether
 *  the form was not opened again since: the answer to an old press must not
 *  close, empty or redden the new one. */
export function useOpening() {
  const nth = useRef(0);
  return {
    opened: () => void nth.current++,
    press: () => {
      const at = nth.current;
      return () => nth.current === at;
    },
  };
}

/** While `on`, try again every few seconds: a screen that could not reach the
 *  server comes back by itself when the connection does. */
export function useTryAgain(on: boolean, again: () => void) {
  const now = useRef(again);
  now.current = again;
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => now.current(), 5000);
    return () => window.clearInterval(id);
  }, [on]);
}

/** While `on`, the tablet does not go dark by itself: an order that comes in
 *  while nobody touches the screen has to be seen. The browser lets go of it
 *  whenever the page is out of sight, so it is asked for again on the way back.
 *  A browser without it, or a battery saver that refuses, changes nothing. */
export function useStayAwake(on: boolean) {
  useEffect(() => {
    if (!on || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let left = false;
    let asking = false;
    let again = false;
    const ask = async () => {
      if (left || document.visibilityState !== "visible" || (lock && !lock.released)) return;
      // One at a time: two answers would be two holds, and only one is given back.
      if (asking) {
        again = true;
        return;
      }
      asking = true;
      again = false;
      try {
        const got = await navigator.wakeLock.request("screen");
        if (left) void got.release();
        else lock = got;
      } catch {
        /* refused: asked again at the next touch or return */
      }
      asking = false;
      if (again) void ask(); // the page may have been away while it was asked
    };
    void ask();
    document.addEventListener("visibilitychange", ask);
    window.addEventListener("pointerdown", ask);
    return () => {
      left = true;
      document.removeEventListener("visibilitychange", ask);
      window.removeEventListener("pointerdown", ask);
      void lock?.release();
    };
  }, [on]);
}

/** Escape leaves what is open, but only when it lies on top: `box` is its dialog.
 *  Without a `box` it is known to be the top one. */
export function useEscape(on: boolean, leave: () => void, box?: React.RefObject<HTMLElement | null>) {
  const now = useRef(leave);
  now.current = leave;
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (box && [...document.querySelectorAll("[role=dialog]")].at(-1) !== box.current) return;
      now.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [on, box]);
}

/** True once the viewport is at least `px` wide. For the few layouts CSS
 * alone cannot express (splitting one list into two cards); everything else
 * is a breakpoint class. Starts false, so the phone layout is the first paint. */
export function useMinWidth(px: number): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const query = window.matchMedia(`(min-width: ${px}px)`);
    const sync = () => setWide(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, [px]);
  return wide;
}
