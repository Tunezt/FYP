// A save that got no answer may be stored all the same. Every save therefore
// carries its own reference, and pressing the button again sends the same one:
// the server then gives the first answer back instead of storing it twice
// (backend/app/core/once.py).
//
// Four rules, and nothing the page says may go beyond them:
//
//   1. One reference belongs to one content. Something else typed in the same
//      form is a save of its own, with its own reference.
//   2. Before another save starts on the same button, the server is asked about
//      the ones without an answer. Asking ends their reference: whatever still
//      arrives with it changes nothing. If nobody can be asked, the new save is
//      not sent either, nor when its form is closed while the page is asking.
//   3. Every message names what it is about.
//   4. What is known is kept on the device for a day, for one person in one
//      café. A form that was closed, a page that was left and a browser that
//      was closed are the same thing.
//
// So a mark is on its way (`air`), without an answer, or ended:
//
//   stored    asked: it was stored        } kept until the same thing is saved
//   unsure    asked: nobody can say       } again: that press asks first
//   lost      asked: it never arrived; or it was typed and never sent (rule 2)
//
// "Once more" is offered when a second press found the first one stored. It is
// a save of its own, with its own reference from the start.
// lib/once.test.mjs walks through all of it.

export type End = "stored" | "unsure" | "lost";
/** What a save is about, enough to say it (lib/saves.ts). */
export type What = { kind?: string; amount?: number; points?: number; name?: string };
export type Mark = {
  key: string; // "POST /api/expenses", never with a phone number in it (keyOf)
  ref: string;
  who: string;
  /** Enough to see later whether the same thing is typed again. */
  print: string;
  what?: What;
  at: number;
  /** How often it was pressed. */
  tries: number;
  /** Requests that are on their way now, and: did one get no answer? */
  air: number;
  cut?: boolean;
  /** The server did not say that it knows references, so "not found" means nothing. */
  blind: boolean;
  /** Where it was pressed: this load of the page, this address, in a sheet or not. */
  load: string;
  view: string;
  sheet: boolean;
  /** The form is not there any more. */
  gone: boolean;
  /** What the server said when it was asked. `saved`: when it was stored. */
  end?: End;
  saved?: string;
  /** Doing it once more would write something new. */
  adds?: boolean;
  told?: boolean;
  /** The person was asked whether this really is a new one: when, and with what typed. */
  asked?: number;
  askedWith?: string;
};
type Offer = { key: string; who: string; print: string; what?: What; at: number; saved: string; ref: string; used: boolean; run: ((ref: string) => Promise<unknown>) | null };
/** Something to tell the person. `run`: records it once more. */
export type News = { kind: End | "again"; key: string; ref: string; at: string; what?: What; run: Offer["run"] };

const KEY = "wp_once";
const DAY = 24 * 60 * 60 * 1000;
const MOST = 50;
/** The second half of a double tap is not an answer to a question. */
const DOUBLE_TAP = 1000;

let offers: Offer[] = [];
let memory: Mark[] | null = null;

export function newKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
const LOAD = newKey();
const viewNow = () => (typeof location === "undefined" ? "" : location.pathname);
const formNow = () => (typeof document === "undefined" ? null : document.querySelector('[role="dialog"]'));
const sheetNow = () => formNow() !== null;
/** The very sheet each save of this load was pressed in: closed and opened again at once is another form. */
const forms = new Map<string, Element | null>();
/** A sheet on its way out (components/ui.tsx) is closed already. */
const closed = (form?: Element | null) => form?.isConnected === false || !!form?.closest?.("[data-closing]");
const formGone = (ref: string) => closed(forms.get(ref));
/** Where a press happened: noted at that moment, because the form can be gone before it is sent. */
const placeNow = () => ({ form: formNow(), view: viewNow() });

// ── Which tabs are open ─────────────────────────────────────────────────────

const LOCK = "wp_once:";
let holding = false;
let others = new Set<string>();
/** Every load of the page holds a lock for as long as it lives, so another tab
 *  sees which ones are open. A browser without locks takes every other tab for
 *  closed: then the server is asked a little early, and a save that was still
 *  on its way is refused, not stored behind anybody's back. */
export async function seeOthers(): Promise<void> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return;
  if (!holding) {
    holding = true;
    void locks.request(LOCK + LOAD, () => new Promise(() => {})).catch(() => {});
  }
  try {
    const { held = [], pending = [] } = await locks.query();
    others = new Set([...held, ...pending].map((l) => l.name ?? "").filter((n) => n.startsWith(LOCK)).map((n) => n.slice(LOCK.length)));
    others.delete(LOAD);
  } catch {
    /* what was seen last still counts */
  }
}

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
      const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
      all = Array.isArray(kept) ? (kept as Mark[]) : [];
    } catch {
      all = [];
    }
  const kept = all.filter((m) => now - m.at < DAY).map((m) => (keyOf(m.key) === m.key ? m : { ...m, key: keyOf(m.key) }));
  if (kept.length < all.length || kept.some((m, i) => m !== all[i])) writeAll(kept);
  return kept;
}
// shortcut: two tabs that write within the same millisecond can undo each other's change; one entry per mark if tills ever run in several tabs.
function writeAll(all: Mark[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(all.slice(-MOST)));
    memory = null;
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
/** The button of a save. A phone number in the address is only told apart from
 *  another one, not written down; doing this twice changes nothing. */
const keyOf = (button: string) => button.replace(/\d{9,}/g, (n) => `~${Number(hash(n).split(".")[1]).toString(36)}`);
/** A PIN never counts, so nothing about it is written down either. */
const printOf = (body: string) => hash(body.replace(/("\w*pin"\s*:\s*)"[^"]*"/gi, '$1""'));
/** Is this the very same thing as that save? */
export const sameAs = (m: { print: string }, body: string) => m.print === printOf(body);

/** What a closed tab had on its way has no one left to hear the answer. */
const inAir = (m: Mark) => m.air > 0 && (m.load === LOAD || others.has(m.load));

/** Everything that is known, with the forms that are not there any more. */
function current(who: string, now: number): Mark[] {
  const before = readAll(now);
  const [view, sheet] = [viewNow(), sheetNow()];
  const there = (m: Mark) => (m.load === LOAD ? inAir(m) || (m.who === who && m.view === view && (!m.sheet || (sheet && !formGone(m.ref)))) : others.has(m.load));
  const all = before.map((m) => (m.gone || there(m) ? m : { ...m, gone: true }));
  if (all.some((m, i) => m !== before[i])) writeAll(all);
  return all;
}

/** The saves whose form is gone and that nobody knows the end of yet. */
export function goneMarks(key?: string, { now = Date.now(), who = "" } = {}): Mark[] {
  return current(who, now).filter((m) => m.who === who && m.gone && !m.end && !inAir(m) && (!key || m.key === key));
}

/** The saves without an answer, for the question before a form is closed; also
 *  one of this form that another tab asked about and nobody was told of yet.
 *  `here`: pressed in the form that is open here. */
export function waiting(who: string, now = Date.now()): (Mark & { here: boolean })[] {
  return current(who, now)
    .filter((m) => m.who === who && !inAir(m) && (!m.end || (m.end === "stored" && !m.told && !m.gone && m.load === LOAD)))
    .map((m) => ({ ...m, here: !m.gone && m.load === LOAD }));
}
export const unanswered = (who: string, now = Date.now()) => waiting(who, now).length > 0;

/** The saves on one button that nobody knows the end of, whoever in this café pressed it. */
export const openOn = (key: string, who: string, now = Date.now()) =>
  readAll(now).filter((m) => m.key === keyOf(key) && m.who.split(":")[0] === who.split(":")[0] && !m.end);

/** This reference is over. */
export function drop(ref: string, now = Date.now()) {
  forms.delete(ref);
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
  const all = current(who, now);
  const marks = all
    .filter((m) => m.who === who && m.gone && m.end && !m.told)
    .map((m): News => ({ kind: m.end!, key: m.key, ref: m.ref, at: m.saved ?? new Date(m.at).toISOString(), what: m.what, run: null }));
  // An offer that was used is gone for good, unless it is still waiting for its answer here.
  const pending = (o: Offer) => all.some((m) => m.ref === o.ref && !m.gone && !m.end);
  return marks.concat(
    offers
      .filter((o) => o.who === who && now - o.at < DAY && (!o.used || pending(o)))
      .map((o): News => ({ kind: "again", key: o.key, ref: o.ref, at: o.saved, what: o.what, run: o.run }))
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
/** `ref`: "once more", with the reference it was offered with. `quiet`: a save
 *  that no message is ever shown about, so nobody is asked anything either.
 *  `at`: where it was pressed, if that was a moment ago. */
type Extra = { who?: string; blind?: boolean; ref?: string; what?: What; quiet?: boolean; at?: ReturnType<typeof placeNow> };

/** The same content that was pressed in this very form and has no answer yet. */
const pressedHere = (all: Mark[], who: string, key: string, print: string) =>
  all.find((m) => m.who === who && m.key === key && m.print === print && m.load === LOAD && !m.gone && !m.end && !offers.some((o) => o.ref === m.ref));

/** The reference for this save, and what to call when it is over. */
export function takeRef(method: string, path: string, body: string, now = Date.now(), { who = "", blind = false, ref: fixed, what, quiet, at = placeNow() }: Extra = {}) {
  const key = keyOf(`${method} ${path}`);
  const print = printOf(body);
  const all = current(who, now);
  const old = fixed ? all.find((m) => m.ref === fixed) : pressedHere(all, who, key, print);
  const ref = fixed ?? old?.ref ?? newKey();
  const tries = (old?.tries ?? 0) + 1;
  const unsure = blind || (old?.blind ?? false);
  writeAll([
    ...all.filter((m) => m.ref !== ref),
    { key, ref, who, print, what, at: now, tries, air: (old?.air ?? 0) + 1, cut: old?.cut, blind: unsure, load: LOAD, view: at.view, sheet: at.form !== null, gone: false },
  ]);
  forms.set(ref, at.form);
  // Typed again and saved: whoever does that no longer needs the offer.
  offers = offers.filter((o) => o.ref === ref || !(o.who === who && o.key === key && o.print === print));
  const offer = offers.find((o) => o.ref === ref);
  if (offer) offer.used = true;
  let offered = false;

  return {
    ref,
    tries,
    blind: unsure,
    /** `saved`: when it was stored, if that was by an earlier press. */
    over(answer: Answer, saved?: string) {
      const m = readAll(now).find((x) => x.ref === ref);
      const left = Math.max(0, (m?.air ?? 0) - 1);
      // A "no" to one press says nothing about another one.
      if (answer === true || answer === "ended" || (answer === "refused" && !left && !m?.cut)) {
        // Its form was closed meanwhile, so nobody saw this answer: it is told like any other.
        if (answer !== "ended" && !fixed && !quiet && !offered && formGone(ref))
          change(ref, answer === true ? { air: left, end: "stored", saved: saved ?? new Date().toISOString() } : { air: left, end: "lost" }, now);
        else drop(ref, now);
        if (offer) offer.used = false;
      } else change(ref, { air: left, ...(answer === false ? { cut: true } : {}) }, now);
      if (offer && answer === true) offers = offers.filter((o) => o !== offer);
      if (offer && answer === "ended") offer.ref = newKey();
    },
    /** The server gave the answer of an earlier press. */
    again(saved: string, run: Offer["run"]) {
      offered = true;
      if (!offer) offers = [...offers, { key, who, print, what, at: now, saved, ref: newKey(), used: false, run }];
    },
  };
}
export type Sent = ReturnType<typeof takeRef>;

/** Not sent: nobody could be asked about `mark`, which has no answer yet. */
export class Held extends Error {
  mark: Mark;
  same: boolean;
  constructor(mark: Mark, same: boolean) {
    super("held");
    this.mark = mark;
    this.same = same;
  }
}

/** Not sent: its form was closed while the page was still asking about an earlier one. */
export class Closed extends Error {}

/** Before a new save starts, the ones without an answer on the same button are
 *  asked about. `stop`: the first one is stored already, or may be. Only the
 *  person knows whether this is a new one, so they are asked; one more press
 *  stores it. Fails with `Held` while nobody can be asked, and with `Closed`
 *  when the person cancelled before anything had left. */
export async function press(method: string, path: string, body: string, ask: Ask, extra: Extra = {}): Promise<{ stop: Mark; same: boolean } | Sent> {
  const [who, key, print, at] = [extra.who ?? "", keyOf(`${method} ${path}`), printOf(body), placeNow()];
  const take = () => takeRef(method, path, body, Date.now(), { ...extra, at });
  await seeOthers();
  if (extra.ref) return take();

  // A "once more" without an answer: this form is not the place where it was pressed.
  offers.filter((o) => o.used && o.who === who && o.key === key).forEach((o) => change(o.ref, { gone: true }, Date.now()));
  const mine = () => current(who, Date.now()).filter((m) => m.who === who && m.key === key);
  const same = (m: Mark) => m.print === print;
  /** What is typed now and is not sent, so that it can be named when its form
   *  is gone. It takes the place of the one before it. "asking": it may still
   *  be sent, so nothing is said about it while this page is open. */
  const notSent = (why: "asking" | "stopped" | null) => {
    mine().filter((m) => m.end === "lost" && (same(m) || (m.load === LOAD && !m.gone))).forEach((m) => drop(m.ref));
    if (!why || extra.quiet || mine().some((m) => same(m) && !m.end)) return;
    const [now, ref] = [Date.now(), newKey()];
    forms.set(ref, at.form);
    writeAll([
      ...readAll(now),
      { key, ref, who, print, what: extra.what, at: now, tries: 0, air: why === "asking" ? 1 : 0, blind: false, load: LOAD, view: at.view, sheet: at.form !== null, gone: false, end: "lost" },
    ]);
  };

  // Another open tab looks after its own form, unless it is about the very same thing.
  const retry = pressedHere(mine(), who, key, print);
  const before = retry ? [] : mine().filter((m) => !m.end && (same(m) || (!inAir(m) && (m.gone || m.load === LOAD))));
  notSent(before.length ? "asking" : null);
  if (retry) return take();
  const settle = async (list: Mark[]) => {
    for (const m of list) {
      try {
        if (inAir(m)) throw new Error("on its way");
        await look(m, ask);
      } catch {
        notSent("stopped");
        throw new Held(m, same(m));
      }
    }
    if (!list.length || extra.quiet || !closed(at.form)) return;
    // The very same is told by the one that was asked about.
    if (!before.some(same)) notSent("stopped");
    throw new Closed("closed");
  };
  const ended = () => mine().filter((m) => m.end && m.end !== "lost");
  const answered = (m: Mark) => m.asked !== undefined && Math.abs(Date.now() - m.asked) > DOUBLE_TAP;
  const stop = (m: Mark) => {
    const asked = m.askedWith === print && m.asked ? m.asked : Date.now();
    ended().filter((x) => x.ref === m.ref || (same(m) && same(x))).forEach((x) => change(x.ref, { told: true, asked, askedWith: print }, Date.now()));
    notSent(m.adds && !same(m) ? "stopped" : null);
    return { stop: m, same: same(m) };
  };

  await settle(before.filter(same));
  const equal = ended().filter((m) => same(m) && m.adds);
  const there = equal.findLast((m) => m.end === "stored") ?? equal.at(-1);
  if (there && !(answered(there) && there.askedWith === print)) return stop(there);

  await settle(before.filter((m) => !same(m)));
  // Corrected in the same form: the first one is there, this one is not.
  const first = ended().filter((m) => !same(m) && m.load === LOAD && !m.gone && !answered(m));
  const corrected = first.findLast((m) => !extra.quiet && method === "POST" && (m.adds || m.what !== undefined));
  if (corrected) return stop(corrected);

  notSent(null);
  [...ended().filter(same), ...first].forEach((m) => drop(m.ref)); // this press takes their place
  return take();
}
