// node --test lib/once.test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const box = new Map();
globalThis.sessionStorage = {
  getItem: (k) => box.get(k) ?? null,
  setItem: (k, v) => void box.set(k, v),
};
const { takeRef } = await import("./once.ts");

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
