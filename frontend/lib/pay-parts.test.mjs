// node --test lib/pay-parts.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { payParts } from "./pay-parts.ts";

test("the parts are the ways the bill is paid", () => {
  assert.deepEqual(payParts("cash", 22000, ""), { cash: 22000, qris: 0, app: 0 });
  assert.deepEqual(payParts("qris", 22000, "5000"), { cash: 0, qris: 22000, app: 0 });
  assert.deepEqual(payParts("app", 22000, "5000"), { cash: 0, qris: 0, app: 22000 });
  assert.deepEqual(payParts("split", 22000, "7000"), { cash: 7000, qris: 15000, app: 0 });
  assert.deepEqual(payParts("split", 22000, ""), { cash: 0, qris: 22000, app: 0 });
});

// Rp 5.000 cash typed, then the customer's points paid the whole bill: the till
// still sent Rp 5.000 and the server refused the sale.
test("points that cover the bill leave nothing to split", () => {
  assert.deepEqual(payParts("split", 0, "5000"), { cash: 0, qris: 0, app: 0 });
});
