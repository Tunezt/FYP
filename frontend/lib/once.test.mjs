// node --test lib/once.test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const box = new Map();
globalThis.sessionStorage = {
  getItem: (k) => box.get(k) ?? null,
  setItem: (k, v) => void box.set(k, v),
};
const { drop, goneMarks, sameAs, takeRef } = await import("./once.ts");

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
  assert.equal(reloaded.sameAs(reloaded.goneMarks()[0], "51000"), null, "nobody knows what it was");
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
