// A save that got no answer may be stored all the same. Every save therefore
// carries its own reference, and pressing the button again sends the same one:
// the server then gives the first answer back instead of storing it twice
// (backend/app/core/once.py).
//
// The reference (a "mark" here) ends once somebody was told what became of the
// save: by its answer, or because the page asked the server afterwards. The page
// asks as soon as the form it was typed in is gone (closed, another page, a
// reload), so a later save that happens to be the same is never taken for it.

export type Mark = {
  key: string; // "POST /api/expenses"
  ref: string;
  sent: string;
  at: number;
  /** Where it was pressed: this load of the page, this address, in a sheet or not. */
  load: string;
  view: string;
  sheet: boolean;
  /** The form is not there any more: ask the server before anything else. */
  gone: boolean;
};
const KEY = "wp_once";
const DAY = 24 * 60 * 60 * 1000;
const MOST = 20;

let flying: { key: string; ref: string; body: string }[] = [];
/** What was sent, for as long as this page is open. Never written down. */
const bodies = new Map<string, string>();
let memory: Mark[] | null = null;

export function newKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
const LOAD = newKey();
const viewNow = () => (typeof location === "undefined" ? "" : location.pathname);
const sheetNow = () => typeof document !== "undefined" && document.querySelector('[role="dialog"]') !== null;

function readAll(now: number): Mark[] {
  let all = memory;
  if (!all)
    try {
      const kept: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
      all = Array.isArray(kept) ? (kept as Mark[]) : [];
    } catch {
      all = [];
    }
  return all.filter((m) => now - m.at < DAY);
}
function writeAll(all: Mark[]) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(all.slice(-MOST)));
  } catch {
    /* storage blocked: a reload forgets, a second press on this page does not */
    memory = all.slice(-MOST);
  }
}

/** Enough to tell two changes apart, no more. */
function hash(text: string) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}.${h}`;
}

/** The saves whose form is gone and that nobody heard about yet. */
export function goneMarks(key?: string, now = Date.now()): Mark[] {
  const before = readAll(now);
  const [view, sheet] = [viewNow(), sheetNow()];
  const inAir = (m: Mark) => flying.some((f) => f.ref === m.ref);
  const all = before.map((m) =>
    m.gone || inAir(m) || (m.load === LOAD && m.view === view && (!m.sheet || sheet)) ? m : { ...m, gone: true }
  );
  if (all.some((m, i) => m !== before[i])) writeAll(all);
  return all.filter((m) => m.gone && !inAir(m) && (!key || m.key === key));
}

/** Somebody was told: this reference is over. */
export function drop(ref: string, now = Date.now()) {
  bodies.delete(ref);
  const all = readAll(now);
  if (all.some((m) => m.ref === ref)) writeAll(all.filter((m) => m.ref !== ref));
}

/** Was this the very same save? null after a reload, when nobody knows. */
export const sameAs = (m: Mark, body: string): boolean | null => (bodies.has(m.ref) ? bodies.get(m.ref) === body : null);

/** The reference for this save, and what to call when it is over.
 *
 *  Something new (POST) that got no answer keeps its reference whatever is
 *  typed next in that form: the server says so when the first one did arrive.
 *  A change to something that exists keeps it only for the very same change,
 *  because the next one is a change of its own. */
export function takeRef(method: string, path: string, body: string, now = Date.now()) {
  const key = `${method} ${path}`;
  const twin = flying.find((f) => f.key === key && f.body === body);
  // A body can hold a PIN, so nothing of a POST is written down.
  const sent = method === "POST" ? "" : hash(body);
  const lost = readAll(now).filter((m) => m.key === key && m.sent === sent && !m.gone && !flying.some((f) => f.ref === m.ref));
  const ref = twin?.ref ?? (lost.find((m) => sameAs(m, body)) ?? lost.at(-1))?.ref ?? newKey();
  if (!twin) {
    bodies.set(ref, body);
    writeAll([...readAll(now).filter((m) => m.ref !== ref), { key, ref, sent, at: now, load: LOAD, view: viewNow(), sheet: sheetNow(), gone: false }]);
  }
  const mine = { key, ref, body };
  flying = [...flying, mine];

  return {
    ref,
    /** `answered`: the server said what became of it. */
    over(answered: boolean) {
      flying = flying.filter((f) => f !== mine);
      if (answered) drop(ref, now);
    },
  };
}
