import { preload } from "react-dom";
import { getActiveLang, translateApiError } from "@/lib/i18n";
import { type Ask, Closed, Held, look, type Mark, openOn, personOf, press, seeOthers, type Sent } from "@/lib/once";
import { nameOf, silent, whatOf, whenAt } from "@/lib/saves";

export { whenAt };

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

/** Puts a public GET in the page's first HTML, so a phone asks for it while the
 * scripts are still coming; the same `api(path)` call then uses that answer. */
export function askEarly(path: string) {
  preload(`${API_URL}${path}`, { as: "fetch", crossOrigin: "anonymous" });
}

export const OWNER_TOKEN_KEY = "wp_owner_token";
/** Proof that the owner has logged in from this browser before. Sent with the
 *  next login, so somebody else's wrong PINs do not make this browser wait. */
export const OWNER_DEVICE_KEY = "wp_owner_device";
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
  /** `X-Once`: "conflict", "ended", or "undone" for a payment that was undone since. */
  once: string | null;

  constructor(status: number, detail: string, openBillId: string | null = null, said: string = detail, decided = true, now: Record<string, unknown> | null = null, once: string | null = null) {
    super(detail);
    this.status = status;
    this.detail = detail;
    this.said = said;
    this.openBillId = openBillId;
    this.decided = decided;
    this.now = now;
    this.once = once;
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
  if (safe)
    return en
      ? "Connection lost, it may not have been saved. Tap once more. It will not be recorded twice."
      : "Koneksi terputus, belum pasti tersimpan. Tekan sekali lagi. Tidak akan tercatat dua kali.";
  return en
    ? "Connection lost, it may not have been saved. Check the list first, then repeat it if it is not there."
    : "Koneksi terputus, belum pasti tersimpan. Cek dulu daftarnya, lalu ulangi kalau belum ada.";
}
// ── A save that an earlier press had stored already ──────────────────────────

/** Something changed in what is known about saves without an answer (lib/once.ts). */
export const EARLIER = "wp:earlier";
/** What is on the screen is from before a save that turned out to be stored. */
export const LOOK_AGAIN = "wp:look-again";
const tell = (what: string) => window.dispatchEvent(new Event(what));
/** Something was saved that other parts of this page also show: they read again. */
export const lookAgain = () => tell(LOOK_AGAIN);

const answers = new WeakMap<object, string>();
/** When this answer was stored, if that was by an earlier press; otherwise null. */
export const already = (answer: unknown): string | null => (typeof answer === "object" && answer !== null ? answers.get(answer) ?? null : null);

const withTime = (words: string, iso: string) =>
  words.replace(/sudah tersimpan/, `sudah tersimpan pukul ${whenAt(iso)}`).replace(/saved after all/, `saved after all, at ${whenAt(iso)}`);

/** The first one is there, or may be. `same`: with the very same content as
 *  what is typed now, which was not sent. */
function thereAlready(m: Mark, same: boolean): ApiError {
  const en = getActiveLang() === "en";
  const [name, at] = [nameOf(m, en), whenAt(m.saved ?? new Date(m.at).toISOString())];
  const words =
    m.end !== "stored"
      ? en
        ? `${name} at ${at} may not have been saved. Check the list first. If it is not there, tap once more.`
        : `${name} pukul ${at} belum pasti tersimpan. Cek dulu daftarnya. Kalau belum ada, tekan sekali lagi.`
      : (en ? `${name} was saved after all, at ${at}. ` : `${name} ternyata sudah tersimpan pukul ${at}. `) +
        (!m.adds
          ? en ? "What is typed now is not recorded." : "Isian yang sekarang tidak dicatat."
          : same
            ? en ? "What is typed now was not. If this is a new entry, tap once more." : "Isian yang sekarang belum. Kalau ini memang catatan baru, tekan sekali lagi."
            : en ? "What is typed now was not. To record this too, tap once more: that makes two entries." : "Isian yang sekarang belum. Kalau mau dicatat juga, tekan sekali lagi: jadi dua catatan.");
  return new ApiError(409, words, null, words, true, null, "conflict");
}

/** Nobody could be asked about the first one, or the form was closed first: this one was not sent. */
function notSent(e: Held | Closed): NoAnswer {
  const en = getActiveLang() === "en";
  if (e instanceof Closed) return new NoAnswer(en ? "The form was closed, so this was not saved." : "Formulirnya sudah ditutup, jadi isian ini tidak disimpan.");
  if (e.same) return new NoAnswer(lostText(true, true, !e.mark.blind));
  const [name, at] = [nameOf(e.mark, en), whenAt(new Date(e.mark.at).toISOString())];
  return new NoAnswer(
    en
      ? `This is not saved yet. ${name} at ${at} may or may not have been saved, and the server cannot be asked right now. Check the internet, then tap once more.`
      : `Isian ini belum disimpan. ${name} pukul ${at} belum pasti tersimpan, dan server belum bisa ditanya. Periksa internet, lalu tekan sekali lagi.`
  );
}

/** Ask what became of a save without an answer, and end its reference: nothing
 *  that still arrives with it changes anything after this. Fails while the
 *  server cannot be asked. null: an older server, which cannot say. */
export const askEnd: Ask = async (m) => {
  const token = m.key.includes(" /pos/") ? getPosToken() : getOwnerToken();
  if (!token || personOf(token) !== m.who) throw new NoAnswer(lostText(true, true, true));
  return askWith(token)(m);
};
const askWith = (token: string): Ask => async (m) => {
  const till = m.key.includes(" /pos/");
  let end: { at: string | null; adds: boolean; busy: boolean };
  try {
    end = await api(`${till ? "/pos" : "/api"}/once/${m.ref}/end`, { method: "POST", token });
  } catch (e) {
    // Only when our own server says so: a proxy without a server behind it answers 404 too.
    if (e instanceof ApiError && e.decided && (e.status === 404 || e.status === 405)) return null;
    throw e;
  }
  if (end.busy) throw new NoAnswer(lostText(true, true, true));
  if (end.at) tell(LOOK_AGAIN);
  return end;
};

/** End every save on this button that got no answer, before the screen says or
 *  does anything that takes them for over. Fails while the server cannot be asked. */
export async function endSaves(method: string, path: string, token: string): Promise<void> {
  await seeOthers();
  for (const m of openOn(`${method} ${path}`, personOf(token))) await look(m, askWith(token));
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

/** The last answer to a question that is asked over and over, and the server's
 *  mark on it. An older server gives no mark, so there is nothing to send back. */
export type Seen = { tag: string; data: unknown } | null;

/** Ask our server. It always comes to an end: an answer, or an error whose
 *  words can be shown as they are. A save sent again after a lost answer is
 *  recognised by the server (lib/once.ts). */
export async function api<T>(
  path: string,
  /** `ref`: "once more" (lib/once.ts), with the reference it was offered with.
   *  `giveUpMs`: only for a page that asks again by itself.
   *  `seen`: a `useRef` of one screen for one path. While the server's answer
   *  stays word for word the same, that same object comes back. */
  opts: { method?: string; body?: unknown; file?: Blob; token?: string | null; ref?: string; seen?: { current: Seen }; giveUpMs?: number } = {}
): Promise<T> {
  const device = path.startsWith("/pos/") ? tillDeviceKey() : null;
  const method = opts.method ?? (opts.body !== undefined || opts.file ? "POST" : "GET");
  const text = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const own = ownRef(path, opts.body);
  const save = method !== "GET" && !/\/quote$|\/(once|by-ref)\/[\w-]+\/end$/.test(path) && (own || !!opts.token);
  let once: Sent | null = null;
  if (save && opts.token && !own) {
    const typed = text ?? (opts.file ? `file ${opts.file.size}` : "");
    const about = { who: personOf(opts.token), blind: !knowsRepeats, ref: opts.ref, what: whatOf(opts.body), quiet: silent(`${method} ${path}`) };
    const go = await press(method, path, typed, askEnd, about)
      .catch((e: unknown) => {
        throw e instanceof Held || e instanceof Closed ? notSent(e) : e;
      })
      .finally(() => tell(EARLIER));
    if ("stop" in go) throw thereAlready(go.stop, go.same);
    once = go;
  }
  const known = opts.seen?.current;
  /** Pressing again cannot store it twice. */
  const safe = own || once?.blind === false;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), opts.giveUpMs ?? (SLOW_ROUTES.test(path) ? 4 * GIVE_UP_MS : GIVE_UP_MS));
  let answered: Parameters<Sent["over"]>[0] = false;
  let stored: string | undefined;
  try {
    let res: Response;
    let data: unknown;
    let json = true;
    try {
      res = await fetch(`${API_URL}${path}`, {
        method,
        signal: stop.signal,
        headers: {
          // Only with something in it: with this header a browser asks the server for permission first, a trip of its own.
          ...(method !== "GET" ? { "Content-Type": opts.file ? "application/octet-stream" : "application/json" } : {}),
          ...(known ? { "If-None-Match": known.tag } : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(device ? { "X-Till-Device": device } : {}),
          ...(once ? { "X-Client-Ref": once.ref, "X-Client-Try": String(once.tries) } : {}),
        },
        body: opts.file ?? text,
      });
      if (known && res.status === 304) return known.data as T;
      const raw = await res.text();
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        json = false;
      }
    } catch {
      throw new NoAnswer(lostText(save, true, safe));
    }
    const mine = res.headers.get("X-Once");
    if (mine !== null) knowsRepeats = true;
    else if (res.ok && json) knowsRepeats = false;
    if (res.ok && json) {
      answered = true;
      const tag = res.headers.get("ETag");
      if (opts.seen) opts.seen.current = tag ? { tag, data } : null;
      const at = mine === "replayed" ? res.headers.get("X-Once-At") : null;
      if (at) {
        if (typeof data === "object" && data !== null) answers.set(data, at);
        if (once) {
          once.again(at, res.headers.get("X-Once-Adds") && !opts.file ? (ref) => api(path, { ...opts, ref }) : null);
          tell(LOOK_AGAIN);
        }
      }
      return data as T;
    }
    const body = (typeof data === "object" && data !== null ? data : {}) as { detail?: unknown; now?: Record<string, unknown> };
    const detail = typeof body.detail === "string" ? body.detail : body.detail !== undefined ? JSON.stringify(body.detail) : null;
    // A page of a proxy, or a wifi login page answering in the server's place.
    if (res.ok || detail === null || (passing(res.status) && !detail)) {
      const status = res.ok ? 502 : res.status;
      const words = lostText(save, false, safe);
      throw new ApiError(status, words, null, words, false);
    }
    answered = mine === "conflict" ? true : mine === "ended" ? "ended" : res.status < 500 ? "refused" : false;
    stored = (mine === "conflict" && res.headers.get("X-Once-At")) || undefined;
    const words = stored ? withTime(translateApiError(detail), stored) : translateApiError(detail);
    if (res.status === 401 && opts.token)
      window.dispatchEvent(new CustomEvent<SignedOut>(SIGNED_OUT, { detail: { token: opts.token, why: translateApiError(detail) } }));
    throw new ApiError(res.status, words, res.headers.get("X-Open-Bill-Id"), detail, res.status < 500, body.now ?? null, mine);
  } finally {
    clearTimeout(timer);
    if (once) {
      once.over(answered, stored);
      tell(EARLIER);
    }
  }
}

type PinLogin = {
  registered: boolean;
  token: string | null;
  device?: string | null; // an older server does not send it
  business?: { language_preference?: string | null };
};

export async function loginWithOwnerPin(phone: string, pin: string): Promise<PinLogin> {
  let device: string | null = null;
  try {
    device = localStorage.getItem(OWNER_DEVICE_KEY);
  } catch {}
  const res = await api<PinLogin>("/auth/login-pin", { body: { phone, pin, ...(device ? { device } : {}) } });
  try {
    if (res.device) localStorage.setItem(OWNER_DEVICE_KEY, res.device);
  } catch {}
  return res;
}

export function getOwnerToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(OWNER_TOKEN_KEY);
}

export function getPosToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(POS_TOKEN_KEY);
}
