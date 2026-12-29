// node --test lib/paper-slip.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { blankSlip, cashierOf, slipBegun } from "./paper-slip.ts";

test("a slip starts without a way of paying and without a cashier", () => {
  assert.deepEqual(blankSlip(), { staffId: "", method: null, note: "" });
  assert.equal(slipBegun(blankSlip()), false);
  for (const part of [{ staffId: "budi" }, { method: "cash" }, { note: "nota 12" }]) assert.equal(slipBegun({ ...blankSlip(), ...part }), true);
});

test("the cashier is asked when there is more than one, and filled in when there is not", () => {
  const [sari, budi] = [{ id: "sari" }, { id: "budi" }];
  assert.equal(cashierOf("", [sari, budi]), "");
  assert.equal(cashierOf("budi", [sari, budi]), "budi");
  assert.equal(cashierOf("", [sari]), "sari");
  assert.equal(cashierOf("", []), ""); // the list is still on its way
});
