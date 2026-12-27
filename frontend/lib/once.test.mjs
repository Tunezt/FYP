// node --test lib/once.test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const box = new Map();
globalThis.sessionStorage = {
  getItem: (k) => box.get(k) ?? null,
  setItem: (k, v) => void box.set(k, v),
};
const { drop, goneMarks, look, news, personOf, press, sameAs, takeRef, told, unanswered } = await import("./once.ts");

beforeEach(() => box.clear());

test("pressed again after a lost answer: the same reference, also when something was changed", () => {
  const a = takeRef("POST", "/api/expenses", "50000");
  a.over(false);
  const b = takeRef("POST", "/api/expenses", "60000");
  assert.equal(b.ref, a.ref);
  b.over(true);
});

test("after an answer the next one is a save of its own", () => {
  const a = takeRef("POST", "/api/expenses", "50000");
  a.over(true);
  assert.notEqual(takeRef("POST", "/api/expenses", "50000").ref, a.ref);
});

test("two taps on their way share one reference, two different saves do not", () => {
  const a = takeRef("POST", "/auth/staff", "Rina");
  const twin = takeRef("POST", "/auth/staff", "Rina");
  const other = takeRef("POST", "/auth/staff", "Budi");
  assert.equal(twin.ref, a.ref);
  assert.notEqual(other.ref, a.ref);
  [a, twin, other].forEach((x) => x.over(true));
});

test("a change keeps its reference only for the very same change", () => {
  const a = takeRef("PATCH", "/api/items/1", "20000");
  a.over(false);
  const same = takeRef("PATCH", "/api/items/1", "20000");
  assert.equal(same.ref, a.ref);
  same.over(false);
  assert.notEqual(takeRef("PATCH", "/api/items/1", "25000").ref, a.ref);
});

test("nothing that was typed is written down, and a day later it is forgotten", () => {
  const a = takeRef("POST", "/auth/staff/1/pin", '{"pin":"9876"}');
  a.over(false);
  assert.ok(!box.get("wp_once").includes("9876"));
  assert.ok(!box.get("wp_once").includes('"sent":"1'));
  assert.notEqual(takeRef("POST", "/auth/staff/1/pin", "x", Date.now() + 25 * 3600 * 1000).ref, a.ref);
});

// ── When a mark ends (siap-putus-5) ─────────────────────────────────────────

const place = (path, sheet = false) => {
  globalThis.location = { pathname: path };
  globalThis.document = { querySelector: () => (sheet ? {} : null) };
};

test("its form closed: the next equal save is a save of its own, and the page has to ask about the first", () => {
  place("/kasir", true);
  const a = takeRef("POST", "/pos/cash", "es batu 20000");
  a.over(false);
  assert.deepEqual(goneMarks(), [], "the sheet is still open");
  place("/kasir", false);
  assert.deepEqual(goneMarks().map((m) => m.ref), [a.ref]);
  place("/kasir", true); // opened again for the next one
  const b = takeRef("POST", "/pos/cash", "es batu 20000");
  assert.notEqual(b.ref, a.ref);
  b.over(true);
  assert.deepEqual(goneMarks().map((m) => m.ref), [a.ref], "still not told");
  drop(a.ref);
  assert.deepEqual(goneMarks(), []);
});

test("another page, or a reload: the same", async () => {
  place("/money");
  const a = takeRef("POST", "/api/expenses", "51000");
  a.over(false);
  place("/sales");
  assert.equal(goneMarks("POST /api/expenses")[0].ref, a.ref);
  place("/money");
  box.clear();
  const b = takeRef("POST", "/api/expenses", "51000");
  b.over(false);
  const reloaded = await import("./once.ts?reloaded");
  assert.deepEqual(reloaded.goneMarks().map((m) => m.ref), [b.ref]);
  assert.equal(reloaded.sameAs(reloaded.goneMarks()[0], "51000"), true, "still known after a reload");
  assert.equal(reloaded.sameAs(reloaded.goneMarks()[0], "52000"), false);
});

test("a save on its way is not asked about", () => {
  place("/kasir", true);
  const a = takeRef("POST", "/pos/cash", "x");
  place("/kasir", false);
  assert.deepEqual(goneMarks(), []);
  a.over(false);
  assert.equal(goneMarks().length, 1);
});

test("two different saves lost at the same moment keep their own references", () => {
  place("/settings", true);
  const a = takeRef("POST", "/auth/staff", "Rina");
  const b = takeRef("POST", "/auth/staff", "Budi");
  a.over(false);
  b.over(false);
  assert.equal(takeRef("POST", "/auth/staff", "Rina").ref, a.ref);
  assert.equal(takeRef("POST", "/auth/staff", "Budi").ref, b.ref);
});

// ── All states of one unanswered save against everything that can happen ─────
// The table stands in units/putus.md, "After the second review". Here is a small
// server that does what backend/app/core/once.py does, a page that does what
// lib/api.ts does with the answers, and one test per row or cell of that table.

const K = "/pos/cash";
const ICE = '{"amount":20000,"reason":"es batu"}';
const GAS = '{"amount":15000,"reason":"gas"}';
const SARI = "cafe1:sari";

/** The server. `knows: false` is the version from before the marks. */
const newServer = (knows = true) => ({ knows, rows: [], kept: new Map(), line: true, slowAsk: null });
function store(srv, ref, body) {
  if (srv.knows) {
    const was = srv.kept.get(ref);
    if (was === "ended") return { over: "ended" };
    if (was) return was.body === body ? { over: true, replayed: was.at } : { over: true, conflict: was.at };
    srv.kept.set(ref, { body, at: "2026-12-28T06:00:00Z" });
  }
  srv.rows.push(body);
  return { over: true };
}
const asks = (srv, who = SARI) => async (m) => {
  await srv.slowAsk;
  if (!srv.line) throw new Error("no connection");
  if (!srv.knows) return null;
  if (m.who !== who) return { at: null, adds: false }; // asked with another login: nothing by that name there
  const was = srv.kept.get(m.ref);
  if (!was) srv.kept.set(m.ref, "ended");
  return was && was !== "ended" ? { at: was.at, adds: true } : { at: null, adds: false };
};
/** What a press does. `net`: "ok", "before" (never arrives), "after" (stored, answer lost), "no" (refused). */
async function save(srv, body, { net = "ok", who = SARI, ref, page = { press }, method = "POST", path = K } = {}) {
  let p;
  try {
    p = await page.press(method, path, body, asks(srv, who), { who, blind: !srv.knows, ref });
  } catch {
    return { says: "try again" };
  }
  if ("stop" in p) return { says: p.stop.end };
  if (net === "before" || !srv.line) return p.over(false), { says: p.blind ? "check the list" : "press again", p };
  if (net === "no") return p.over("refused"), { says: "refused", p };
  const got = store(srv, p.ref, body);
  if (net === "after") return p.over(false), { says: p.blind ? "check the list" : "press again", p };
  if (got.replayed) p.again(got.replayed, (r) => save(srv, body, { who, ref: r, page }));
  p.over(got.over);
  return { says: got.replayed ? "again" : got.conflict ? "changed" : got.over === "ended" ? "too late" : "stored", p };
}
/** What the page does every two seconds. */
async function tick(srv, who = SARI, page = { goneMarks, look }) {
  for (const m of page.goneMarks(undefined, { who })) await page.look(m, asks(srv, who)).catch(() => {});
}
const told_ = (who = SARI, page = { news }) => page.news(who).map((n) => n.kind);
const open = () => place("/kasir", true);
const shut = () => place("/kasir", false);
/** A save of ice without an answer, its form still open. */
async function lost(srv, net = "after", more = {}) {
  open();
  return (await save(srv, ICE, { net, ...more })).p;
}
const real = Date.now;
beforeEach(() => {
  Date.now = real;
  for (const who of [SARI, "cafe1:budi", "cafe2:"]) for (let i = 0; i < 2; i++) news(who).forEach((n) => told(n.ref));
  box.clear();
});
const later = (ms) => (Date.now = () => real() + ms);

for (const [net, end] of [["after", "stored"], ["before", "lost"]]) {
  test(`open, ${end}: line back, time passes: the page keeps still, and closing the form would not claim anything`, async () => {
    const srv = newServer();
    await lost(srv, net);
    await tick(srv);
    assert.deepEqual(told_(), []);
    assert.equal(unanswered(SARI), true);
  });

  test(`open, ${end}: the same pressed again is there once, and the page says by which press`, async () => {
    const srv = newServer();
    await lost(srv, net);
    assert.equal((await save(srv, ICE)).says, end === "stored" ? "again" : "stored");
    assert.deepEqual(srv.rows, [ICE]);
    assert.deepEqual(told_(), end === "stored" ? ["again"] : []);
    assert.equal(unanswered(SARI), false);
  });

  test(`open, ${end}: something else typed in the same form is never lost and never taken for the first`, async () => {
    const srv = newServer();
    await lost(srv, net);
    const first = await save(srv, GAS);
    assert.equal(first.says, end === "stored" ? "changed" : "stored");
    if (end === "stored") await save(srv, GAS);
    assert.deepEqual(srv.rows, end === "stored" ? [ICE, GAS] : [GAS]);
  });

  test(`gone, ${end}: closed, the line comes back: the page says what became of it, once`, async () => {
    const srv = newServer();
    await lost(srv, net);
    shut();
    srv.line = false;
    await tick(srv);
    assert.deepEqual(told_(), [], "nothing is claimed while nobody could ask");
    srv.line = true;
    await tick(srv);
    assert.deepEqual(told_(), [end]);
    told(news(SARI)[0].ref);
    await tick(srv);
    assert.deepEqual(told_(), []);
  });

  test(`gone, ${end}: form opened again BEFORE the page asked, the same typed: that press asks first`, async () => {
    const srv = newServer();
    await lost(srv, net);
    shut();
    goneMarks(undefined, { who: SARI });
    open();
    const again = await save(srv, ICE);
    assert.equal(again.p === undefined, end === "stored", "stopped, or simply stored");
    assert.equal(srv.rows.length, 1);
  });

  test(`${end}: form opened again AFTER the page asked in the background, the same typed (finding 1)`, async () => {
    const srv = newServer();
    await lost(srv, net);
    shut();
    srv.line = false;
    await tick(srv);
    open();
    srv.line = true;
    await tick(srv);
    assert.deepEqual(told_(), [end], "also said while the new form is open");
    const again = await save(srv, ICE);
    if (end === "lost") {
      assert.equal(again.says, "stored");
      assert.deepEqual(told_(), [], "'tidak masuk, ulangi' does not stay after it was repeated");
      return assert.equal(srv.rows.length, 1);
    }
    assert.equal(again.p, undefined, "asked first");
    assert.equal(srv.rows.length, 1, "nothing twice without a word");
    later(1500);
    assert.equal((await save(srv, ICE)).p?.tries, 1);
    assert.equal(srv.rows.length, 2, "one more press stores it");
  });
}

test("stored: closing the message does not forget it, and a double tap is no answer to the question", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  await tick(srv);
  told(news(SARI)[0].ref);
  open();
  assert.equal((await save(srv, ICE)).p, undefined);
  assert.equal((await save(srv, ICE)).p, undefined, "the second half of the same tap");
  assert.equal(srv.rows.length, 1);
  later(1500);
  await save(srv, ICE);
  assert.equal(srv.rows.length, 2);
  // From here on it is over: the next one is simply stored.
  await save(srv, ICE);
  assert.equal(srv.rows.length, 3);
});

test("stored: other content is simply stored, and the first is still compared when it is typed again", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  await tick(srv);
  open();
  assert.equal((await save(srv, GAS)).says, "stored");
  assert.deepEqual(told_(), ["stored"], "and it is still said");
  assert.equal((await save(srv, ICE)).p, undefined);
  assert.deepEqual(srv.rows, [ICE, GAS]);
});

test("stored and unsure after a reload: the same is still recognised, other content is not held up", async () => {
  for (const knows of [true, false]) {
    const srv = newServer(knows);
    const first = await import(`./once.ts?before${knows}`);
    open();
    await save(srv, ICE, { net: "after", page: first });
    const page = await import(`./once.ts?after${knows}`);
    shut();
    await tick(srv, SARI, page);
    assert.deepEqual(told_(SARI, page), [knows ? "stored" : "unsure"]);
    open();
    assert.equal((await save(srv, GAS, { page })).says, "stored");
    assert.equal((await save(srv, ICE, { page })).p, undefined);
    assert.deepEqual(srv.rows, [ICE, GAS]);
    page.news(SARI).forEach((n) => page.told(n.ref));
    box.clear();
  }
});

test("a day later nothing is held against a new save", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  await tick(srv);
  open();
  later(25 * 3600 * 1000);
  assert.deepEqual(told_(), []);
  assert.equal((await save(srv, ICE)).says, "stored");
  assert.equal(srv.rows.length, 2);
});

test("sent: closed, reloaded or left while it is on its way: asked only when that try is over", async () => {
  const srv = newServer();
  open();
  const p = await press("POST", K, ICE, asks(srv), { who: SARI });
  shut();
  await tick(srv);
  assert.equal(srv.kept.size, 0, "not ended under its feet");
  p.over(false);
  await tick(srv);
  assert.deepEqual(told_(), ["lost"]);
  // The copy that was still on its way comes too late.
  assert.equal(store(srv, p.ref, ICE).over, "ended");
  assert.equal(srv.rows.length, 0);
});

test("the question itself hangs or fails: nothing is said, the press waits for the answer or asks to try again", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  goneMarks(undefined, { who: SARI });
  let go;
  srv.slowAsk = new Promise((done) => (go = done));
  const background = tick(srv);
  open();
  const pressed = save(srv, ICE);
  assert.deepEqual(told_(), []);
  go();
  await background;
  assert.equal((await pressed).p, undefined);
  assert.equal(srv.rows.length, 1);

  box.clear();
  srv.slowAsk = null;
  await lost(srv);
  shut();
  srv.line = false;
  await tick(srv);
  open();
  assert.equal((await save(srv, GAS)).says, "try again");
  srv.line = true;
  assert.equal((await save(srv, GAS)).says, "stored");
});

// ── Offered, used ───────────────────────────────────────────────────────────

async function offered(srv) {
  await lost(srv);
  await save(srv, ICE);
  shut();
  const [offer] = news(SARI);
  assert.equal(offer.kind, "again");
  return offer;
}

test("offered: once more is stored once, and the offer is gone (finding 2)", async () => {
  const srv = newServer();
  const offer = await offered(srv);
  await offer.run(offer.ref);
  assert.equal(srv.rows.length, 2);
  assert.deepEqual(told_(), []);
});

test("used, its answer lost: pressed again it is the same one, and no offer comes back (finding 2)", async () => {
  for (const net of ["after", "before"]) {
    const srv = newServer();
    const offer = await offered(srv);
    await save(srv, ICE, { ref: offer.ref, net });
    assert.deepEqual(told_(), ["again"], "still there to be pressed again");
    await offer.run(offer.ref);
    assert.equal(srv.rows.length, 2);
    assert.deepEqual(told_(), []);
  }
});

test("used, its answer lost, message closed or page left: the page asks, and there is nothing to press any more", async () => {
  for (const leave of [(o) => told(o.ref), () => place("/sales")]) {
    const srv = newServer();
    const offer = await offered(srv);
    await save(srv, ICE, { ref: offer.ref, net: "after" });
    leave(offer);
    await tick(srv);
    assert.deepEqual(told_(), ["stored"]);
    assert.equal(news(SARI)[0].run, null);
    assert.equal(srv.rows.length, 2);
    told(news(SARI)[0].ref);
    box.clear();
  }
});

test("used, its answer lost, then typed again in the form: asked first, no third one without a word", async () => {
  const srv = newServer();
  const offer = await offered(srv);
  await save(srv, ICE, { ref: offer.ref, net: "after" });
  open();
  assert.equal((await save(srv, ICE)).p, undefined);
  assert.equal(srv.rows.length, 2);
  assert.deepEqual(told_(), []);
});

test("used, refused: nothing was stored, so the offer stays", async () => {
  const srv = newServer();
  const offer = await offered(srv);
  await save(srv, ICE, { ref: offer.ref, net: "no" });
  assert.deepEqual(told_(), ["again"]);
  await offer.run(news(SARI)[0].ref);
  assert.equal(srv.rows.length, 2);
});

test("used, never arrived, and a copied tab asked about it: too late once, and the next press does store it", async () => {
  const srv = newServer();
  const offer = await offered(srv);
  await save(srv, ICE, { ref: offer.ref, net: "before" });
  srv.kept.set(offer.ref, "ended"); // the copy asked meanwhile
  assert.equal((await save(srv, ICE, { ref: offer.ref })).says, "too late");
  assert.deepEqual(told_(), ["again"], "nothing was stored, so it is still offered");
  const next = news(SARI)[0];
  assert.equal((await save(srv, ICE, { ref: next.ref })).says, "stored");
  assert.equal(srv.rows.length, 2);
  assert.deepEqual(told_(), []);
});

test("offered: typed again and saved instead: the offer goes, because that was the second one", async () => {
  const srv = newServer();
  await offered(srv);
  open();
  await save(srv, GAS);
  assert.deepEqual(told_(), ["again"], "something else says nothing about it");
  await save(srv, ICE);
  assert.deepEqual(told_(), []);
  assert.deepEqual(srv.rows, [ICE, GAS, ICE]);
});

// ── A server that did not know marks (finding 3) ────────────────────────────

test("sent to the old server, asked at the new one: never 'tidak masuk'", async () => {
  const srv = newServer(false);
  assert.equal((await lost(srv)).blind, true);
  shut();
  srv.knows = true;
  await tick(srv);
  assert.deepEqual(told_(), ["unsure"]);
  open();
  assert.equal((await save(srv, ICE)).says, "unsure");
  assert.equal(srv.rows.length, 1);
  later(1500);
  await save(srv, ICE);
  assert.equal(srv.rows.length, 2);
});

test("still blind when it is pressed again at the new server and gets lost there", async () => {
  const srv = newServer(false);
  await lost(srv, "before");
  srv.knows = true;
  assert.equal((await save(srv, ICE, { net: "before" })).says, "check the list");
});

test("sent to the new server, which has been put back since: nobody can say", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  srv.knows = false;
  await tick(srv);
  assert.deepEqual(told_(), ["unsure"]);
});

// ── One café, one person (finding 4) ────────────────────────────────────────

test("another person or another café hears nothing and is not held up; back at the first it is settled", async () => {
  for (const other of ["cafe1:budi", "cafe2:"]) {
    for (const when of ["before it was asked", "after it was asked"]) {
      const srv = newServer();
      await lost(srv);
      if (when === "after it was asked") {
        shut();
        await tick(srv);
      }
      shut();
      await tick(srv, other);
      assert.deepEqual(told_(other), [], when);
      open();
      assert.equal((await save(srv, ICE, { who: other })).says, "stored");
      assert.equal(srv.rows.length, 2);
      shut();
      await tick(srv);
      assert.deepEqual(told_(), ["stored"], when);
      told(news(SARI)[0].ref);
      box.clear();
    }
  }
});

test("a renewed login is the same person, another café or cashier is not", () => {
  const token = (c) => `x.${Buffer.from(JSON.stringify(c)).toString("base64url")}.y`;
  const a = personOf(token({ business_id: "b1", staff_id: "s1", iat: 1 }));
  assert.equal(a, personOf(token({ business_id: "b1", staff_id: "s1", iat: 2 })));
  assert.notEqual(a, personOf(token({ business_id: "b1", staff_id: "s2" })));
  assert.notEqual(a, personOf(token({ business_id: "b2", staff_id: "s1" })));
  assert.notEqual(personOf("demo"), personOf("other"));
});

test("a copied tab asks for itself; the first tab's next press is still answered truly", async () => {
  const srv = newServer();
  await lost(srv);
  const copy = await import("./once.ts?copy");
  const [m] = copy.goneMarks(undefined, { who: SARI });
  assert.equal((await asks(srv)(m)).at !== null, true);
  // The first tab keeps its own mark, and the form is still open there.
  box.clear();
  const srv2 = newServer();
  const p = await lost(srv2, "before");
  srv2.kept.set(p.ref, "ended"); // the copy asked meanwhile
  assert.equal((await save(srv2, ICE)).says, "too late");
  assert.equal((await save(srv2, ICE)).says, "stored");
  assert.equal(srv2.rows.length, 1);
});

// ── Refused, and changes to something that exists ───────────────────────────

test("a refusal is told once: nothing left to ask when the form is closed", async () => {
  const srv = newServer();
  await lost(srv, "no");
  shut();
  await tick(srv);
  assert.deepEqual(told_(), []);
  assert.equal(srv.kept.size, 0);
});

test("a refusal of the second press says nothing about the first", async () => {
  const srv = newServer();
  await lost(srv);
  await save(srv, ICE, { net: "no" });
  shut();
  await tick(srv);
  assert.deepEqual(told_(), ["stored"]);
});

test("a change (PATCH) is told and then over: saving it again is no question", async () => {
  const srv = newServer();
  const patch = { method: "PATCH", path: "/api/items/1" };
  const ask = async () => ({ at: "2026-12-28T06:00:00Z", adds: false });
  await lost(srv, "after", patch);
  shut();
  for (const m of goneMarks(undefined, { who: SARI })) await look(m, ask);
  assert.deepEqual(told_(), ["stored"]);
  open();
  assert.equal((await save(srv, ICE, patch)).says, "stored");
  assert.deepEqual(told_(), []);
});

test("every press has its number, and a new reference starts at one", async () => {
  const srv = newServer();
  assert.equal((await lost(srv, "before")).tries, 1);
  assert.equal((await save(srv, ICE, { net: "before" })).p.tries, 2);
  assert.equal((await save(srv, ICE)).p.tries, 3);
  assert.equal((await save(srv, ICE)).p.tries, 1);
});

test("a PIN leaves no trace: two different ones are written down the same", async () => {
  const seen = ["1111", "9876"].map((pin) => {
    box.clear();
    place("/settings", true);
    takeRef("POST", "/auth/staff", `{"name":"Rina","pin":"${pin}"}`).over(false);
    return JSON.parse(box.get("wp_once"))[0].print;
  });
  assert.equal(seen[0], seen[1]);
});
