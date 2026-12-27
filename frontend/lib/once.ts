// A save that got no answer may be stored all the same. Every save therefore
// carries its own reference, and pressing the button again sends the same one:
// the server then gives the first answer back instead of storing it twice
// (backend/app/core/once.py).
//
// Everything the page knows about such a save stands here, in one place. A mark
// is in exactly one of these states, and lib/once.test.mjs walks through all of
// them against everything that can happen meanwhile:
//
//   sent      on its way
//   open      no answer, and the form it was typed in is still there:
//             pressed again it carries the same reference
//   gone      no answer, and the form is closed, left or reloaded:
//             the page asks the server what became of it
//   stored    asked: it was stored        } kept until the same thing is saved
//   unsure    asked: nobody can say       } again: that press asks first
//   lost      asked: it never arrived, and a late copy is refused from now on
//   offered   pressed again, and the server gave the first answer back: "once
//             more" is a save of its own, with its own reference from the start
//
// A mark belongs to one person in one café. Nobody else hears about it.

export type End = "stored" | "unsure" | "lost";
export type Mark = {
  key: string; // "POST /api/expenses"
  ref: string;
  who: string;
  /** For a change to something that exists: what it changes. */
  sent: string;
  /** Enough to see later whether the same thing is typed again. */
  print: string;
  at: number;
  /** How often it was pressed. */
  tries: number;
  /** The server did not say that it knows references, so "not found" means nothing. */
  blind: boolean;
  /** Where it was pressed: this load of the page, this address, in a sheet or not. */
  load: string;
  view: string;
  sheet: boolean;
  /** The form is not there any more: ask the server before anything else. */
  gone: boolean;
  /** What the server said when it was asked. `saved`: when it was stored. */
  end?: End;
  saved?: string;
  /** Doing it once more would write something new. */
  adds?: boolean;
  told?: boolean;
  /** The same thing was pressed again and the person was asked, at this moment. */
  asked?: number;
};
type Offer = { key: string; who: string; print: string; at: number; saved: string; ref: string; used: boolean; run: ((ref: string) => Promise<unknown>) | null };
/** Something to tell the person. `run`: records it once more. */
export type News = { kind: End | "again"; key: string; ref: string; at: string; run: Offer["run"] };

const KEY = "wp_once";
const DAY = 24 * 60 * 60 * 1000;
const MOST = 50;
/** The second half of a double tap is not an answer to a question. */
const DOUBLE_TAP = 1000;

let flying: { key: string; ref: string; body: string; who: string }[] = [];
let offers: Offer[] = [];
let memory: Mark[] | null = null;

export function newKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
const LOAD = newKey();
const viewNow = () => (typeof location === "undefined" ? "" : location.pathname);
const sheetNow = () => typeof document !== "undefined" && document.querySelector('[role="dialog"]') !== null;

/** The café and the person a login belongs to; a renewed login is the same person. */
export function personOf(token: string): string {
  try {
    const c = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return `${c.business_id}:${c.staff_id ?? ""}`;
  } catch {
    return hash(token);
  }
}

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
const change = (ref: string, by: Partial<Mark>, now: number) => writeAll(readAll(now).map((m) => (m.ref === ref ? { ...m, ...by } : m)));

/** Enough to tell two changes apart, no more. */
function hash(text: string) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}.${h}`;
}
/** A PIN never counts, so nothing about it is written down either. */
const printOf = (body: string) => hash(body.replace(/("\w*pin"\s*:\s*)"[^"]*"/gi, '$1""'));
/** Is this the very same thing as that save? */
export const sameAs = (m: { print: string }, body: string) => m.print === printOf(body);

const inAir = (ref: string) => flying.some((f) => f.ref === ref);

/** The saves whose form is gone and that nobody knows the end of yet. */
export function goneMarks(key?: string, { now = Date.now(), who = "" } = {}): Mark[] {
  const before = readAll(now);
  const [view, sheet] = [viewNow(), sheetNow()];
  const all = before.map((m) =>
    m.gone || inAir(m.ref) || (m.who === who && m.load === LOAD && m.view === view && (!m.sheet || sheet)) ? m : { ...m, gone: true }
  );
  if (all.some((m, i) => m !== before[i])) writeAll(all);
  return all.filter((m) => m.who === who && m.gone && !m.end && !inAir(m.ref) && (!key || m.key === key));
}

/** Is there a save without an answer whose form is still there? */
export function unanswered(who: string, now = Date.now()): boolean {
  goneMarks(undefined, { now, who });
  return readAll(now).some((m) => m.who === who && !m.gone && !m.end && !inAir(m.ref));
}

/** This reference is over. */
export function drop(ref: string, now = Date.now()) {
  const all = readAll(now);
  if (all.some((m) => m.ref === ref)) writeAll(all.filter((m) => m.ref !== ref));
}

// ── Asking the server ───────────────────────────────────────────────────────

/** null: this server cannot say. It fails while the server cannot be asked. */
export type Ask = (m: Mark) => Promise<{ at: string | null; adds: boolean } | null>;
const asking = new Map<string, Promise<void>>();

/** Ask what became of a save, and write that down. */
export function look(m: Mark, ask: Ask): Promise<void> {
  const going =
    asking.get(m.ref) ??
    ask(m)
      .then((said) => {
        const end: End = said?.at ? "stored" : !said || m.blind ? "unsure" : "lost";
        change(m.ref, { end, saved: said?.at ?? undefined, adds: said?.at ? said.adds : m.key.startsWith("POST ") }, Date.now());
      })
      .finally(() => asking.delete(m.ref));
  asking.set(m.ref, going);
  return going;
}

/** What this person has not been told yet, oldest first. */
export function news(who: string, now = Date.now()): News[] {
  const marks = readAll(now)
    .filter((m) => m.who === who && m.end && !m.told)
    .map((m): News => ({ kind: m.end!, key: m.key, ref: m.ref, at: m.saved ?? new Date(m.at).toISOString(), run: null }));
  // An offer that was used is gone for good, unless it is still waiting for its answer here.
  const waiting = (o: Offer) => readAll(now).some((m) => m.ref === o.ref && !m.gone && !m.end);
  return marks.concat(
    offers
      .filter((o) => o.who === who && now - o.at < DAY && (!o.used || waiting(o)))
      .map((o): News => ({ kind: "again", key: o.key, ref: o.ref, at: o.saved, run: o.run }))
  );
}

/** The person closed the message. What may be there already is still compared
 *  with the next save, and a "once more" without an answer is asked about. */
export function told(ref: string, now = Date.now()) {
  offers = offers.filter((o) => o.ref !== ref);
  const m = readAll(now).find((x) => x.ref === ref);
  if (!m) return;
  if (!m.end) change(ref, { gone: true }, now);
  else if (m.end === "lost" || !m.adds) drop(ref, now);
  else change(ref, { told: true }, now);
}

// ── Saving ──────────────────────────────────────────────────────────────────

/** true: the server said what became of it. "refused": it said no to this
 *  press. "ended": it takes this reference no more. false: no answer. */
type Answer = boolean | "refused" | "ended";
type Extra = { who?: string; blind?: boolean; ref?: string };

/** The reference for this save, and what to call when it is over.
 *
 *  Something new (POST) that got no answer keeps its reference whatever is
 *  typed next in that form: the server says so when the first one did arrive.
 *  A change to something that exists keeps it only for the very same change,
 *  because the next one is a change of its own. `fixed`: "once more", which
 *  keeps the reference it was offered with. */
export function takeRef(method: string, path: string, body: string, now = Date.now(), { who = "", blind = false, ref: fixed }: Extra = {}) {
  const key = `${method} ${path}`;
  const print = printOf(body);
  // A body can hold a PIN, so nothing of a POST is written down here.
  const sent = method === "POST" ? "" : hash(body);
  const all = readAll(now);
  const twin = fixed ? undefined : flying.find((f) => f.who === who && f.key === key && f.body === body);
  const open = all.filter((m) => m.who === who && m.key === key && m.sent === sent && !m.gone && !m.end && !inAir(m.ref) && !offers.some((o) => o.ref === m.ref));
  const known = fixed ?? twin?.ref;
  const old = known ? all.find((m) => m.ref === known) : open.find((m) => m.print === print) ?? open.at(-1);
  const ref = known ?? old?.ref ?? newKey();
  const tries = (old?.tries ?? 0) + 1;
  const unsure = blind || (old?.blind ?? false);
  writeAll([
    ...all.filter((m) => m.ref !== ref),
    { key, ref, who, sent, print, at: now, tries, blind: unsure, load: LOAD, view: viewNow(), sheet: sheetNow(), gone: false },
  ]);
  // Typed again and saved: whoever does that no longer needs the offer.
  offers = offers.filter((o) => o.ref === ref || !(o.who === who && o.key === key && o.print === print));
  const offer = offers.find((o) => o.ref === ref);
  if (offer) offer.used = true;
  const mine = { key, ref, body, who };
  flying = [...flying, mine];

  return {
    ref,
    tries,
    blind: unsure,
    over(answer: Answer) {
      flying = flying.filter((f) => f !== mine);
      // A "no" to a second press says nothing about the first one.
      if (answer === true || answer === "ended" || (answer === "refused" && tries === 1 && !inAir(ref))) {
        drop(ref, now);
        if (offer) offer.used = false;
      }
      if (offer && answer === true) offers = offers.filter((o) => o !== offer);
      if (offer && answer === "ended") offer.ref = newKey();
    },
    /** The server gave the answer of an earlier press. */
    again(saved: string, run: Offer["run"]) {
      if (!offer) offers = [...offers, { key, who, print, at: now, saved, ref: newKey(), used: false, run }];
    },
  };
}
export type Sent = ReturnType<typeof takeRef>;

/** Before a new save starts, the old ones on the same button are looked up.
 *  `stop`: the same thing is stored already, or may be. Only the person knows
 *  whether this is a new one, so they are asked; one more press stores it. */
export async function press(method: string, path: string, body: string, ask: Ask, extra: Extra = {}): Promise<{ stop: Mark } | Sent> {
  const [who, key] = [extra.who ?? "", `${method} ${path}`];
  if (!extra.ref) {
    // A "once more" without an answer: this form is not the place where it was pressed.
    offers.filter((o) => o.used && o.who === who && o.key === key).forEach((o) => change(o.ref, { gone: true }, Date.now()));
    for (const m of goneMarks(key, { who })) await look(m, ask);
    const now = Date.now();
    const same = readAll(now).filter((m) => m.who === who && m.key === key && m.end && sameAs(m, body));
    const there = same.findLast((m) => m.adds && m.end === "stored") ?? same.findLast((m) => m.adds && m.end === "unsure");
    if (there && !(there.asked && Math.abs(now - there.asked) > DOUBLE_TAP)) {
      same.forEach((m) => change(m.ref, { told: true, asked: there.asked ?? now }, now));
      return { stop: there };
    }
    same.forEach((m) => drop(m.ref, now));
  }
  return takeRef(method, path, body, Date.now(), extra);
}
