import { getActiveLang, translateApiError } from "@/lib/i18n";
import { takeRef } from "@/lib/once";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

export const OWNER_TOKEN_KEY = "wp_owner_token";
export const POS_TOKEN_KEY = "wp_pos_token";
export const POS_PAIRING_KEY = "wp_pos_pairing";
export const POS_DEVICE_KEY = "wp_pos_device";

/** kasir-1: a key this browser makes for itself once and keeps. It goes with
 *  every till request, so a café that has switched on "satu perangkat saja"
 *  can tell its tablet from anyone else's phone. Made even while that switch
 *  is off, so turning it on later needs nothing done on the tablet. */
export function tillDeviceKey(): string | null {
  if (typeof window === "undefined") return null;
  try {
    let key = localStorage.getItem(POS_DEVICE_KEY);
    if (!key) {
      const bytes = new Uint8Array(24);
      crypto.getRandomValues(bytes);
      key = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      localStorage.setItem(POS_DEVICE_KEY, key);
    }
    return key;
  } catch {
    return null; // storage blocked: the till still works wherever the lock is off
  }
}

export class ApiError extends Error {
  status: number;
  detail: string;
  /** bill-1: a 409 for a table that already has an open bill names that bill. */
  openBillId: string | null;
  /** `detail` before it was put in the language of that moment. */
  said: string;
  /** Our own server decided this. False for anything a proxy in between says,
   *  and for a server in trouble: then the request may have arrived all the same. */
  decided: boolean;
  /** What the form's fields hold now, when somebody else changed them (409). */
  now: Record<string, unknown> | null;

  constructor(status: number, detail: string, openBillId: string | null = null, said: string = detail, decided = true, now: Record<string, unknown> | null = null) {
    super(detail);
    this.status = status;
    this.detail = detail;
    this.said = said;
    this.openBillId = openBillId;
    this.decided = decided;
    this.now = now;
  }
}

/** No answer at all. `message` says so in plain words. */
export class NoAnswer extends Error {}

/** What to show for a failure: the server's own words, or ours when it had none. */
export const sayFailure = (e: unknown, fallback: string) => (e instanceof ApiError ? e.detail : e instanceof NoAnswer ? e.message : fallback);

const GIVE_UP_MS = 30_000;
const SLOW_ROUTES = /^\/api\/(catalog-import|receipts\/|expenses$)/; // a photo or a workbook on a slow line
/** This server recognises a save that arrives twice. An older one does not say so. */
let knowsRepeats = false;

function lostText(save: boolean, noAnswer: boolean, safe: boolean): string {
  const en = getActiveLang() === "en";
  if (!save)
    return noAnswer
      ? en
        ? "Could not connect to the server. Check the internet, then try again."
        : "Tidak bisa terhubung ke server. Periksa internet, lalu coba lagi."
      : en
        ? "The server is not answering right now. Wait a moment, then try again."
        : "Server sedang tidak menjawab. Tunggu sebentar, lalu coba lagi.";
  if (safe || knowsRepeats)
    return en
      ? "Connection lost, it may not have been saved. Tap once more. It will not be recorded twice."
      : "Koneksi terputus, belum pasti tersimpan. Tekan sekali lagi. Tidak akan tercatat dua kali.";
  return en
    ? "Connection lost, it may not have been saved. Check the list first, then repeat it if it is not there."
    : "Koneksi terputus, belum pasti tersimpan. Cek dulu daftarnya, lalu ulangi kalau belum ada.";
}
/** The server no longer takes this login: it ended, or the person was switched
 *  off. Whoever drew the screen decides what happens to what is on it. */
export const SIGNED_OUT = "wp:signed-out";
export type SignedOut = { token: string; why: string };

/** Answers that say "later", not "no". */
const passing = (status: number) => status >= 500 || status === 408 || status === 429;

/** These say for themselves whether they arrived: a payment and an order carry
 *  a `client_ref`, a kitchen ticket cannot take the same step twice. */
const ownRef = (path: string, body: unknown) =>
  path.startsWith("/pos/kitchen/") || (typeof body === "object" && body !== null && "client_ref" in body);

/** Ask our server. It always comes to an end: an answer, or an error whose
 *  words can be shown as they are. A save sent again after a lost answer is
 *  recognised by the server (lib/once.ts). */
export async function api<T>(
  path: string,
  opts: { method?: string; body?: unknown; file?: Blob; token?: string | null } = {}
): Promise<T> {
  const device = path.startsWith("/pos/") ? tillDeviceKey() : null;
  const method = opts.method ?? (opts.body !== undefined || opts.file ? "POST" : "GET");
  const text = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const own = ownRef(path, opts.body);
  const save = method !== "GET" && !path.endsWith("/quote") && (own || !!opts.token);
  const once = save && opts.token && !own ? takeRef(method, path, text ?? "") : null;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), SLOW_ROUTES.test(path) ? 4 * GIVE_UP_MS : GIVE_UP_MS);
  let answered = false;
  try {
    let res: Response;
    let data: unknown;
    let json = true;
    try {
      res = await fetch(`${API_URL}${path}`, {
        method,
        signal: stop.signal,
        headers: {
          "Content-Type": opts.file ? "application/octet-stream" : "application/json",
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(device ? { "X-Till-Device": device } : {}),
          ...(once ? { "X-Client-Ref": once.ref } : {}),
        },
        body: opts.file ?? text,
      });
      const raw = await res.text();
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        json = false;
      }
    } catch {
      throw new NoAnswer(lostText(save, true, own));
    }
    const mine = res.headers.get("X-Once");
    if (mine !== null) knowsRepeats = true;
    else if (res.ok && json) knowsRepeats = false;
    if (res.ok && json) {
      answered = true;
      return data as T;
    }
    const body = (typeof data === "object" && data !== null ? data : {}) as { detail?: unknown; now?: Record<string, unknown> };
    const detail = typeof body.detail === "string" ? body.detail : body.detail !== undefined ? JSON.stringify(body.detail) : null;
    // A page of a proxy, or a wifi login page answering in the server's place.
    if (res.ok || detail === null || (passing(res.status) && !detail)) {
      const status = res.ok ? 502 : res.status;
      const words = lostText(save, false, own);
      throw new ApiError(status, words, null, words, false);
    }
    if (mine === "conflict") answered = true;
    if (res.status === 401 && opts.token)
      window.dispatchEvent(new CustomEvent<SignedOut>(SIGNED_OUT, { detail: { token: opts.token, why: translateApiError(detail) } }));
    throw new ApiError(res.status, translateApiError(detail), res.headers.get("X-Open-Bill-Id"), detail, res.status < 500, body.now ?? null);
  } finally {
    clearTimeout(timer);
    once?.over(answered);
  }
}

export function getOwnerToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(OWNER_TOKEN_KEY);
}

export function getPosToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(POS_TOKEN_KEY);
}
