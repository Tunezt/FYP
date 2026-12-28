// node --test lib/once.test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const box = new Map();
globalThis.localStorage = {
  getItem: (k) => box.get(k) ?? null,
  setItem: (k, v) => void box.set(k, v),
};
const { drop, goneMarks, Held, look, news, openOn, personOf, press, sameAs, seeOthers, takeRef, told, unanswered, waiting } = await import("./once.ts");

beforeEach(() => box.clear());

test("pressed again after a lost answer: the same reference; something else gets its own, after the first was asked about", async () => {
  const a = takeRef("POST", "/api/expenses", "50000");
  a.over(false);
  const again = takeRef("POST", "/api/expenses", "50000");
  assert.equal(again.ref, a.ref);
  again.over(false);
  const asked = [];
  const b = await press("POST", "/api/expenses", "60000", async (m) => (asked.push(m.ref), { at: null, adds: false }));
  assert.deepEqual(asked, [a.ref], "asked before the changed one is sent");
  assert.notEqual(b.ref, a.ref);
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
async function save(srv, body, { net = "ok", who = SARI, ref, page = { press }, method = "POST", path = K, ask = asks(srv, who) } = {}) {
  let p;
  try {
    p = await page.press(method, path, body, ask, { who, blind: !srv.knows, ref, what: { name: body } });
  } catch {
    return { says: "try again" };
  }
  if ("stop" in p) return { says: p.stop.end, stop: p.stop };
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
    assert.equal(first.says, "stored");
    if (end === "stored") {
      assert.equal(sameAs(first.stop, ICE), true, "stopped, and the first one is named");
      assert.deepEqual(srv.rows, [ICE]);
      later(1500);
      await save(srv, GAS);
    }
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

test("used, its answer lost, then something else typed: that is stored at once, and the first is told by its own name", async () => {
  const srv = newServer();
  const offer = await offered(srv);
  await save(srv, ICE, { ref: offer.ref, net: "after" });
  open();
  assert.equal((await save(srv, GAS)).says, "stored");
  assert.deepEqual(srv.rows, [ICE, ICE, GAS]);
  assert.deepEqual(news(SARI).map((n) => [n.kind, n.what.name]), [["stored", ICE]]);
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

// ── After the third review: one reference, one content (siap-putus-12) ──────
// The table stands in units/putus.md, "After the third review".

const said = (who = SARI, page = { news }) => page.news(who).map((n) => `${n.kind} ${n.what?.name}`);

test("corrected, and that press gets no answer either: each is told by its own name (finding 1)", async () => {
  for (const net of ["after", "before"]) {
    const srv = newServer();
    await lost(srv);
    assert.equal((await save(srv, GAS)).stop.what.name, ICE, "the first is there, this one is not sent");
    later(1500);
    await save(srv, GAS, { net });
    Date.now = real;
    shut();
    await tick(srv);
    assert.deepEqual(said(), [`${net === "after" ? "stored" : "lost"} ${GAS}`], "the first was told in the form");
    assert.deepEqual(srv.rows, net === "after" ? [ICE, GAS] : [ICE]);
    news(SARI).forEach((n) => told(n.ref));
    box.clear();
  }
});

test("corrected while the line is gone: not sent, and both are named afterwards (findings 1 and 3)", async () => {
  for (const [net, end] of [["after", "stored"], ["before", "lost"]]) {
    const srv = newServer();
    await lost(srv, net);
    srv.line = false;
    await assert.rejects(press("POST", K, GAS, asks(srv), { who: SARI, what: { name: GAS } }), (e) => e instanceof Held && !e.same && e.mark.what.name === ICE);
    assert.deepEqual(said(), [], "the form itself says it");
    assert.deepEqual(waiting(SARI).map((m) => [m.what.name, m.here]), [[ICE, true]]);
    shut();
    srv.line = true;
    await tick(srv);
    assert.deepEqual(said().sort(), [`${end} ${ICE}`, `lost ${GAS}`].sort());
    assert.deepEqual(srv.rows, end === "stored" ? [ICE] : []);
    news(SARI).forEach((n) => told(n.ref));
    box.clear();
  }
});

test("something else after the form was closed, the line still gone: it is not lost without a word (finding 3)", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  srv.line = false;
  await tick(srv);
  open();
  assert.equal((await save(srv, GAS)).says, "try again");
  shut();
  srv.line = true;
  await tick(srv);
  assert.deepEqual(said().sort(), [`lost ${GAS}`, `stored ${ICE}`].sort());
  // Typed again: "tidak masuk, ulangi" goes, because that is what is happening.
  open();
  assert.equal((await save(srv, GAS)).says, "stored");
  assert.deepEqual(said(), [`stored ${ICE}`]);
  assert.deepEqual(srv.rows, [ICE, GAS]);
});

test("corrected twice while the line is gone: only the last one was meant", async () => {
  const srv = newServer();
  await lost(srv);
  srv.line = false;
  await save(srv, GAS);
  await save(srv, '{"amount":1}');
  srv.line = true;
  shut();
  await tick(srv);
  assert.deepEqual(said().sort(), ['lost {"amount":1}', `stored ${ICE}`].sort());
});

test("corrected and changed back: that is the first one again", async () => {
  const srv = newServer();
  const a = await lost(srv);
  srv.line = false;
  await save(srv, GAS);
  srv.line = true;
  const back = await save(srv, ICE);
  assert.equal(back.p.ref, a.ref);
  assert.deepEqual(srv.rows, [ICE]);
  shut();
  await tick(srv);
  assert.deepEqual(told_(), ["again"], "nothing is said about what was only typed on the way");
});

test("the same typed again while the line is gone: the close question knows it may be stored (finding 6)", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  srv.line = false;
  await tick(srv);
  open();
  assert.equal((await save(srv, ICE)).says, "try again");
  assert.deepEqual(waiting(SARI).map((m) => [m.what.name, m.here]), [[ICE, false]]);
  shut();
  srv.line = true;
  await tick(srv);
  assert.deepEqual(said(), [`stored ${ICE}`], "once, and not also as lost");
});

test("the same is stored already, and about another one nobody can be asked: the page says what it does know", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  await tick(srv);
  const other = await import("./once.ts?elsewhere");
  open();
  await save(srv, GAS, { net: "before", page: other }); // without an answer, from a tab that is closed since
  srv.line = false;
  assert.equal((await save(srv, ICE)).stop?.what.name, ICE, "not: this is not saved yet");
  assert.deepEqual(srv.rows, [ICE]);
});

test("the shift counted again: the first count is named, and nothing asks to repeat the second (finding 1)", async () => {
  const srv = newServer();
  const close = { path: "/pos/shift/close", ask: async () => ({ at: "2026-12-28T00:17:00Z", adds: false }) };
  await lost(srv, "after", close);
  assert.equal((await save(srv, GAS, close)).stop.what.name, ICE);
  shut();
  await tick(srv);
  assert.deepEqual(said(), []);
  assert.deepEqual(srv.rows, [ICE]);
});

test("a changed setting: the first one is ended before the next is sent, so it cannot come late over it", async () => {
  const srv = newServer();
  const patch = { method: "PATCH", path: "/api/items/1" };
  const a = await lost(srv, "before", patch);
  assert.equal((await save(srv, GAS, patch)).says, "stored");
  assert.equal(store(srv, a.ref, ICE).over, "ended");
  assert.deepEqual(srv.rows, [GAS]);
});

test("two requests from one press: a no to one says nothing about the other", async () => {
  open();
  const [a, twin] = [1, 2].map(() => takeRef("POST", K, ICE, Date.now(), { who: SARI }));
  assert.equal(twin.ref, a.ref);
  a.over("refused");
  twin.over(false);
  assert.equal(unanswered(SARI), true, "the other one got no answer");
  drop(a.ref);
  const [b, second] = [1, 2].map(() => takeRef("POST", K, ICE, Date.now(), { who: SARI }));
  b.over("refused");
  second.over("refused");
  assert.equal(unanswered(SARI), false, "both refused: nothing left to ask");
});

test("closed and opened again before the page looked: that is another form, and the first is still told", async () => {
  const sheet = () => {
    const el = { isConnected: true };
    globalThis.document = { querySelector: () => (el.isConnected ? el : null) };
    return el;
  };
  const srv = newServer();
  const first = sheet();
  await save(srv, ICE, { net: "before" });
  first.isConnected = false;
  sheet();
  assert.equal((await save(srv, GAS)).says, "stored");
  assert.deepEqual(said(), [`lost ${ICE}`]);
  // The very same typed again that fast: asked about first, not stored twice.
  const again = newServer();
  const second = sheet();
  await save(again, ICE, { net: "after" });
  second.isConnected = false;
  sheet();
  assert.equal((await save(again, ICE)).stop?.end, "stored");
  assert.deepEqual(again.rows, [ICE]);
});

// ── A closed browser and a second tab (finding 4) ───────────────────────────

/** The browser: tabs hold a lock for as long as they are open. */
let locks = [];
const browser = { request: (name) => (locks.push(name), new Promise(() => {})), query: async () => ({ held: locks.map((name) => ({ name })), pending: [] }) };
let tabs = 0;
async function newTab() {
  const before = locks.length;
  const page = await import(`./once.ts?tab${++tabs}`);
  await page.seeOthers();
  const lock = locks[before];
  return { ...page, close: () => (locks = locks.filter((l) => l !== lock)) };
}
const withTabs = (name, run) =>
  test(name, async () => {
    locks = [];
    Object.defineProperty(globalThis, "navigator", { value: { locks: browser }, configurable: true });
    try {
      await run();
    } finally {
      locks = [];
      Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    }
  });
/** What the page does every two seconds, in this tab. */
const look2 = async (srv, page, who = SARI) => (await page.seeOthers(), tick(srv, who, page));

withTabs("the browser is closed instead of the form: opened anew, the page asks and tells", async () => {
  for (const [net, end] of [["after", "stored"], ["before", "lost"]]) {
    const srv = newServer();
    const old = await newTab();
    open();
    await save(srv, ICE, { net, page: old });
    old.close();
    const page = await newTab();
    shut();
    await look2(srv, page);
    assert.deepEqual(said(SARI, page), [`${end} ${ICE}`]);
    box.clear();
  }
});

withTabs("closed while the save was on its way: nobody waits for that answer any more, so it is asked about", async () => {
  const srv = newServer();
  const old = await newTab();
  open();
  const p = await old.press("POST", K, ICE, asks(srv), { who: SARI, what: { name: ICE } });
  old.close();
  const page = await newTab();
  await look2(srv, page);
  assert.deepEqual(said(SARI, page), [`lost ${ICE}`]);
  assert.equal(store(srv, p.ref, ICE).over, "ended", "a late copy is not stored behind that sentence");
});

withTabs("closed, and typed again in the new browser before the page asked: that press asks first", async () => {
  const srv = newServer();
  const old = await newTab();
  open();
  await save(srv, ICE, { net: "after", page: old });
  old.close();
  const page = await newTab();
  assert.equal((await save(srv, ICE, { page })).stop?.end, "stored");
  assert.deepEqual(srv.rows, [ICE]);
});

withTabs("closed with something typed that was not sent: that is named too", async () => {
  const srv = newServer();
  const old = await newTab();
  open();
  await save(srv, ICE, { net: "after", page: old });
  srv.line = false;
  await save(srv, GAS, { page: old });
  old.close();
  srv.line = true;
  const page = await newTab();
  await look2(srv, page);
  assert.deepEqual(said(SARI, page).sort(), [`lost ${GAS}`, `stored ${ICE}`].sort());
});

withTabs("closed while the question about the first one was still out: the second one is named as well", async () => {
  const srv = newServer();
  const old = await newTab();
  open();
  await save(srv, ICE, { net: "after", page: old });
  const answered = asks(srv);
  let go;
  srv.slowAsk = new Promise((done) => (go = done));
  const pressed = save(srv, GAS, { page: old });
  await new Promise(setImmediate);
  shut();
  assert.deepEqual(said(SARI, old), [], "it may still be sent, so it is not called lost");
  old.close();
  const page = await newTab();
  for (const m of page.goneMarks(undefined, { who: SARI })) {
    srv.slowAsk = null;
    await page.look(m, answered);
  }
  assert.deepEqual(said(SARI, page).sort(), [`lost ${GAS}`, `stored ${ICE}`].sort());
  go();
  await pressed;
});

withTabs("closed, and the login gone too: the message waits for the same person", async () => {
  const srv = newServer();
  const old = await newTab();
  open();
  await save(srv, ICE, { net: "after", page: old });
  old.close();
  const page = await newTab();
  shut();
  await look2(srv, page, "cafe1:budi");
  assert.deepEqual(said("cafe1:budi", page), []);
  await look2(srv, page);
  assert.deepEqual(said(SARI, page), [`stored ${ICE}`]);
});

withTabs("two tabs open: neither ends the other's save, on its way or with its form still open", async () => {
  const srv = newServer();
  const [one, two] = [await newTab(), await newTab()];
  open();
  const p = await one.press("POST", K, ICE, asks(srv), { who: SARI, what: { name: ICE } });
  await look2(srv, two);
  assert.equal((await save(srv, GAS, { page: two })).says, "stored", "another note does not wait for it");
  p.over(false);
  await look2(srv, two);
  assert.equal(srv.kept.has(p.ref), false, "nobody asked under the first tab's feet");
  assert.deepEqual(said(SARI, two), []);
  assert.deepEqual(two.waiting(SARI).map((m) => [m.what.name, m.here]), [[ICE, false]], "but the close question there knows about it");
  assert.equal((await save(srv, ICE, { page: one })).says, "stored");
  assert.deepEqual(srv.rows, [GAS, ICE]);
});

withTabs("two tabs open, the very same typed in both: never twice without a word", async () => {
  const srv = newServer();
  const [one, two] = [await newTab(), await newTab()];
  open();
  const p = await one.press("POST", K, ICE, asks(srv), { who: SARI, what: { name: ICE } });
  assert.equal((await save(srv, ICE, { page: two })).says, "try again", "still on its way in the other tab");
  store(srv, p.ref, ICE);
  p.over(false);
  assert.equal((await save(srv, ICE, { page: two })).stop?.end, "stored");
  assert.deepEqual(srv.rows, [ICE]);
});

withTabs("one of two tabs is closed: the other one tells", async () => {
  const srv = newServer();
  const [one, two] = [await newTab(), await newTab()];
  open();
  await save(srv, ICE, { net: "after", page: one });
  await look2(srv, two);
  assert.deepEqual(said(SARI, two), []);
  one.close();
  await look2(srv, two);
  assert.deepEqual(said(SARI, two), [`stored ${ICE}`]);
});

test("a browser that cannot tell which tabs are open asks early: refused, not stored behind anybody's back", async () => {
  const srv = newServer();
  const [one, two] = [await import("./once.ts?nolock1"), await import("./once.ts?nolock2")];
  open();
  const p = await one.press("POST", K, ICE, asks(srv), { who: SARI, what: { name: ICE } });
  await look2(srv, two);
  assert.deepEqual(said(SARI, two), [`lost ${ICE}`]);
  assert.equal(store(srv, p.ref, ICE).over, "ended");
  assert.deepEqual(srv.rows, []);
});

// ── After the fourth review (siap-putus-16) ─────────────────────────────────

/** A sheet of its own, that can be closed at any moment. */
function sheet(more = {}) {
  const el = { isConnected: true, ...more };
  globalThis.location = { pathname: "/kasir" };
  globalThis.document = { querySelector: () => (el.isConnected ? el : null) };
  return { el, close: () => (el.isConnected = false) };
}
/** Ice without an answer, corrected to gas and pressed: the page is still asking about the ice. */
async function asking(srv, net, more) {
  const form = sheet(more);
  await save(srv, ICE, { net });
  let go;
  srv.slowAsk = new Promise((done) => (go = done));
  const pressed = save(srv, GAS);
  await new Promise(setImmediate);
  return { form, pressed, answer: () => ((srv.slowAsk = null), go()) };
}

for (const [net, end] of [["after", "stored"], ["before", "lost"]]) {
  test(`cancelled while the page is still asking about the first (${end}): the corrected one is not sent, and both are named`, async () => {
    const srv = newServer();
    const { form, pressed, answer } = await asking(srv, net);
    form.close();
    answer();
    assert.equal((await pressed).p, undefined, "nothing had left yet, and nothing leaves any more");
    assert.deepEqual(srv.rows, end === "stored" ? [ICE] : []);
    await tick(srv);
    assert.deepEqual(said().sort(), [`${end} ${ICE}`, `lost ${GAS}`].sort());
  });
}

test("cancelled while asking, and the form opened again at once: the old press is not sent from the new form", async () => {
  const srv = newServer();
  const { form, pressed, answer } = await asking(srv, "before");
  form.close();
  sheet();
  answer();
  assert.equal((await pressed).p, undefined);
  assert.deepEqual(srv.rows, []);
  assert.deepEqual(said().sort(), [`lost ${GAS}`, `lost ${ICE}`].sort(), "also said while the new form is open");
  assert.equal((await save(srv, GAS)).says, "stored");
  assert.deepEqual(srv.rows, [GAS]);
});

test("a sheet on its way out is closed already", async () => {
  const srv = newServer();
  let leaving = false;
  const { pressed, answer } = await asking(srv, "before", { closest: () => (leaving ? {} : null) });
  leaving = true;
  answer();
  assert.equal((await pressed).p, undefined);
  assert.deepEqual(srv.rows, []);
});

test("cancelled while the same thing is asked about: one message about it, not two that contradict each other", async () => {
  const srv = newServer();
  const first = sheet();
  await save(srv, ICE, { net: "after" });
  first.close();
  const second = sheet();
  let go;
  srv.slowAsk = new Promise((done) => (go = done));
  const pressed = save(srv, ICE);
  await new Promise(setImmediate);
  second.close();
  srv.slowAsk = null;
  go();
  assert.equal((await pressed).p, undefined);
  await tick(srv);
  assert.deepEqual(said(), [`stored ${ICE}`]);
  assert.deepEqual(srv.rows, [ICE]);
});

test("closed after it has left: whatever the server answers, the end is told", async () => {
  for (const [answer, arrives, end] of [[true, true, "stored"], ["refused", false, "lost"], [false, true, "stored"], [false, false, "lost"]]) {
    const srv = newServer();
    const form = sheet();
    const p = await press("POST", K, ICE, asks(srv), { who: SARI, what: { name: ICE } });
    form.close();
    if (arrives) store(srv, p.ref, ICE);
    p.over(answer);
    await tick(srv);
    assert.deepEqual(said(), [`${end} ${ICE}`], `answer ${answer}`);
    news(SARI).forEach((n) => told(n.ref));
    box.clear();
  }
});

test("closed after it has left, on a server that cannot be asked: its own answer is believed", async () => {
  const srv = newServer(false);
  const form = sheet();
  const p = await press("POST", K, ICE, asks(srv), { who: SARI, blind: true, what: { name: ICE } });
  form.close();
  p.over(true);
  await tick(srv);
  assert.deepEqual(said(), [`stored ${ICE}`], "not: may not have been saved");
});

test("stored by the first tap, and closed before that was said: told once, not twice", async () => {
  const srv = newServer();
  const form = sheet();
  await save(srv, ICE, { net: "after" });
  const p = await press("POST", K, ICE, asks(srv), { who: SARI, what: { name: ICE } });
  form.close();
  p.again("2026-12-28T06:00:00Z", null);
  p.over(true);
  await tick(srv);
  assert.deepEqual(said(), [`again ${ICE}`]);
});

test("a phone number in the address is not written down, and two numbers are two requests", () => {
  place("/settings");
  const off = (n) => takeRef("DELETE", `/api/business/owner-numbers/${n}`, "");
  const [a, b] = [off("6281255500077"), off("6281255500078")];
  a.over(false);
  b.over(false);
  assert.doesNotMatch(box.get("wp_once"), /6281255/);
  assert.notEqual(a.ref, b.ref);
  assert.equal(off("6281255500077").ref, a.ref, "pressed again: the same one");
  assert.equal(off("6281255500078").ref, b.ref);
  assert.equal(openOn("DELETE /api/business/owner-numbers/6281255500077", "").length, 1);
});

test("a mark of the version before, with the number still in it, is recognised and cleaned", () => {
  place("/settings");
  const a = takeRef("DELETE", "/api/business/owner-numbers/6281255500077", "");
  a.over(false);
  const [mark] = JSON.parse(box.get("wp_once"));
  box.set("wp_once", JSON.stringify([{ ...mark, key: "DELETE /api/business/owner-numbers/6281255500077" }]));
  assert.equal(waiting("").length, 1);
  assert.doesNotMatch(box.get("wp_once"), /6281255/, "gone the first time the page looks");
  assert.equal(takeRef("DELETE", "/api/business/owner-numbers/6281255500077", "").ref, a.ref);
});

test("a mark older than a day is taken out the next time the page looks, not only skipped", async () => {
  const srv = newServer();
  await lost(srv);
  shut();
  later(25 * 3600 * 1000);
  await tick(srv);
  assert.equal(box.get("wp_once"), "[]");
});

test("the storage was full for a moment: what was written down after that counts", () => {
  open();
  const set = localStorage.setItem;
  localStorage.setItem = () => {
    throw new Error("full");
  };
  const a = takeRef("POST", K, ICE);
  localStorage.setItem = set;
  a.over(false);
  assert.equal(JSON.parse(box.get("wp_once")).length, 1);
  box.set("wp_once", "[]"); // another tab settled it
  assert.equal(openOn(`POST ${K}`, "").length, 0);
});

withTabs("closed in the very moment of the press: still that form, so its end is told", async () => {
  const srv = newServer();
  const page = await newTab();
  const form = sheet();
  const pressed = page.press("POST", K, ICE, asks(srv), { who: SARI, what: { name: ICE } });
  form.close(); // before the page has seen which tabs are open
  const p = await pressed;
  const said1 = store(srv, p.ref, ICE);
  p.over(said1.over);
  assert.deepEqual(said(SARI, page), [`stored ${ICE}`]);
});

withTabs("cancelled in another tab, which had asked: the close question of the first form does not call it unsaved", async () => {
  const srv = newServer();
  const [one, two] = [await newTab(), await newTab()];
  sheet();
  await save(srv, ICE, { net: "after", page: one });
  const second = sheet();
  let go;
  srv.slowAsk = new Promise((done) => (go = done));
  const pressed = save(srv, ICE, { page: two });
  await new Promise(setImmediate);
  second.close();
  srv.slowAsk = null;
  go();
  assert.equal((await pressed).p, undefined);
  globalThis.document = { querySelector: () => ({ isConnected: true }) };
  assert.deepEqual(one.waiting(SARI).map((m) => [m.what.name, m.here]), [[ICE, true]]);
});
