// node --test lib/old-shift.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { asksNow, goesOn, withGoOn } from "./old-shift.ts";

const calm = { waiting: true, old: true, lines: 0, bill: false, windows: [null, false, undefined] };

test("the question about an old shift comes between two orders, never in one", () => {
  assert.equal(asksNow(calm), true);
  assert.equal(asksNow({ ...calm, lines: 1 }), false); // a slow line at sign-in: the cashier has begun
  assert.equal(asksNow({ ...calm, bill: true }), false); // a table's bill on the panel
  assert.equal(asksNow({ ...calm, windows: [null, { item: "Teh Tarik" }] }), false); // choosing the size of the first dish
  assert.equal(asksNow({ ...calm, windows: [true] }), false); // paying
  // The order is done and the window closed: now, before the next one.
  assert.equal(asksNow({ ...calm, lines: 0, windows: [false] }), true);
});

test("nothing is asked about today's shift, or when nobody has to be asked", () => {
  assert.equal(asksNow({ ...calm, old: false }), false);
  assert.equal(asksNow({ ...calm, waiting: false }), false);
});

test("two people on one tablet: each shift remembers its own answer for that day", () => {
  let stored = withGoOn(null, "budi", "2026-12-29");
  assert.deepEqual([goesOn(stored, "budi", "2026-12-29"), goesOn(stored, "sari", "2026-12-29")], [true, false]);
  stored = withGoOn(stored, "sari", "2026-12-29");
  stored = withGoOn(stored, "budi", "2026-12-29"); // again: still one line each
  assert.deepEqual([goesOn(stored, "budi", "2026-12-29"), goesOn(stored, "sari", "2026-12-29")], [true, true]);
  assert.equal(stored.split("\n").length, 2);
});

test("the next business day everybody is asked again, and old answers are not kept", () => {
  const stored = withGoOn(withGoOn(null, "budi", "2026-12-29"), "sari", "2026-12-29");
  assert.equal(goesOn(stored, "budi", "2026-12-30"), false);
  const next = withGoOn(stored, "budi", "2026-12-30");
  assert.equal(next, "budi 2026-12-30");
  assert.equal(goesOn(next, "sari", "2026-12-30"), false);
});

test("what a page from before kept still counts", () => {
  assert.equal(goesOn("budi 2026-12-29", "budi", "2026-12-29"), true);
  assert.equal(goesOn(null, "budi", "2026-12-29"), false);
});
