// A save that got no answer may be stored all the same. Every save therefore
// carries its own reference, and pressing the button again sends the same one:
// the server then gives the first answer back instead of storing it twice
// (backend/app/core/once.py). The reference is let go only once the answer is in.

type Kept = { ref: string; sent: string; at: number };
const KEY = "wp_once";
const DAY = 24 * 60 * 60 * 1000;

const flying = new Map<string, { ref: string; body: string }[]>();

function readAll(now: number): Record<string, Kept> {
  try {
    const all = JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, Kept>;
    return Object.fromEntries(Object.entries(all).filter(([, k]) => now - k.at < DAY));
  } catch {
    return {};
  }
}
function writeAll(all: Record<string, Kept>) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage blocked: a reload forgets, a second press on this page does not */
    memory = all;
  }
}
let memory: Record<string, Kept> | null = null;
const all = (now: number) => memory ?? readAll(now);

/** Enough to tell two changes apart, no more. */
function mark(text: string) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}.${h}`;
}

export function newKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The reference for this save, and what to call when it is over.
 *
 *  Something new (POST) that got no answer keeps its reference whatever is
 *  typed next: the server says so when the first one did arrive. A change to
 *  something that exists keeps it only for the very same change, because the
 *  next one is a change of its own. */
export function takeRef(method: string, path: string, body: string, now = Date.now()) {
  const key = `${method} ${path}`;
  const inAir = flying.get(key) ?? [];
  const twin = inAir.find((f) => f.body === body);
  // A body can hold a PIN, so nothing of a POST is written down.
  const sent = method === "POST" ? "" : mark(body);
  const lost = all(now)[key];
  const ref = twin?.ref ?? (inAir.length === 0 && lost && lost.sent === sent ? lost.ref : newKey());
  // shortcut: one lost save per route is remembered; two different ones lost at
  // the same moment on one screen would need a list.
  if (!twin && inAir.length === 0) writeAll({ ...all(now), [key]: { ref, sent, at: now } });
  const mine = { ref, body };
  flying.set(key, [...inAir, mine]);

  return {
    ref,
    /** `answered`: the server said what became of it. */
    over(answered: boolean) {
      const rest = (flying.get(key) ?? []).filter((f) => f !== mine);
      if (rest.length) flying.set(key, rest);
      else flying.delete(key);
      if (!answered) return;
      const { [key]: kept, ...others } = all(now);
      if (kept?.ref === ref) writeAll(others);
    },
  };
}
