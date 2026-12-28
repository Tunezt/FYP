// node --test lib/still-there.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { isOut, keepSame, leftOf, MOST, roomFor, sizeOut, stepQty } from "./still-there.ts";

const nasi = (over, sizes = [{ id: "s", available: true, servings_left: 2 }]) => ({
  id: "n", current_stock: "0", made_to_order: true, variants: sizes, available: true, left: "0", ...over,
});
const teh = (over) => ({ id: "t", current_stock: "5", made_to_order: false, variants: [{ id: "u", available: true, servings_left: null }], available: true, left: "3", ...over });

test("a dish is out when the server says so, a counted item too", () => {
  assert.equal(isOut(nasi()), false);
  assert.equal(isOut(nasi({ available: false })), true);
  assert.equal(isOut(teh({ available: false, left: "0" })), true); // 5 on the books, all on open tables
  assert.equal(leftOf(teh()), 3);
  assert.equal(sizeOut({ available: false }), true);
});

test("an older server: as it was", () => {
  const old = ({ available, left, ...i }) => ({ ...i, variants: [{ id: "s" }] });
  assert.equal(isOut(old(nasi())), false);
  assert.equal(isOut(old(teh())), false);
  assert.equal(isOut(old(teh({ current_stock: "0" }))), true);
  assert.equal(sizeOut({}), false);
  assert.equal(roomFor(old(nasi()), "s", [], 0), MOST);
  assert.equal(roomFor(old(teh()), "s", [{ sizeId: "s", qty: 1 }], 2), 2);
});

test("each size has its own room", () => {
  const two = nasi({}, [{ id: "kecil", available: true, servings_left: 3 }, { id: "besar", available: false, servings_left: 0 }]);
  assert.equal(roomFor(two, "kecil", [{ sizeId: "kecil", qty: 1 }, { sizeId: "besar", qty: 1 }], 0), 2);
  assert.equal(roomFor(two, "besar", [], 0), 0);
  assert.equal(roomFor(two, null, [], 0), MOST); // the size is not chosen yet
  assert.equal(roomFor(teh(), "u", [{ sizeId: "u", qty: 2 }], 9), 1); // what this bill sent is off `left` already
});

test("less takes one off, more stops at what there is", () => {
  assert.equal(stepQty(5, -1, 1), 4);
  assert.equal(stepQty(1, -1, 0), 0);
  assert.equal(stepQty(5, 1, 1), 5);
  assert.equal(stepQty(1, 1, 2), 2);
});

test("only what changed is a new object", () => {
  const before = [nasi(), teh()];
  assert.equal(keepSame(before, structuredClone(before)), before);
  const after = keepSame(before, [nasi({ available: false }), teh()]);
  assert.notEqual(after[0], before[0]);
  assert.equal(after[1], before[1]);
  assert.deepEqual(keepSame(before, [teh()]).map((i) => i.id), ["t"]);
});
