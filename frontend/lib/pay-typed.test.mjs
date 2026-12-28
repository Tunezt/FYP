// node --test lib/pay-typed.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { keepPay, NOTHING_TYPED, payWay, renameOrder, payOf, typeFor } from "./pay-typed.ts";

const full = {
  way: { mode: "split", ojol: false },
  cashPart: "7000",
  tendered: "100000",
  customer: { id: "c1", name: "Budi", phone: "0812" },
  customerQuery: "bud",
  customerNew: { name: "Ani", phone: "0813" },
  usePoints: true,
  voucherCode: "HEMAT5",
  billDiscount: "5000",
  managerPin: "4567",
  deliveryAddress: "Jl. Mawar 1",
  deliveryPhone: "0814",
};

test("every field is tried here", () => {
  assert.deepEqual(Object.keys(full).sort(), Object.keys(NOTHING_TYPED).sort());
  for (const [field, empty] of Object.entries(NOTHING_TYPED)) assert.notDeepEqual(full[field], empty, field);
});

// Table B was charged with table A's points, voucher and cash.
test("another order starts with nothing, and the first one keeps its own", () => {
  let all = typeFor({}, "A", full);
  assert.deepEqual(payOf(all, "B"), NOTHING_TYPED);
  all = typeFor(all, "B", { tendered: "50000" });
  assert.deepEqual(payOf(all, "B"), { ...NOTHING_TYPED, tendered: "50000" });
  assert.deepEqual(payOf(all, "A"), full);
});

test("a new order that is saved keeps what was typed, and leaves nothing behind", () => {
  const all = renameOrder(typeFor({}, "new", full), "new", "A");
  assert.deepEqual(payOf(all, "A"), full);
  assert.deepEqual(payOf(all, "new"), NOTHING_TYPED);
  assert.equal(renameOrder(all, "new", "A"), all); // nothing typed: what A has stays
  assert.equal(renameOrder(all, "A", "A"), all);
});

test("the way of paying follows the kind of order", () => {
  assert.equal(payWay(null, false), "cash");
  assert.equal(payWay(null, true), "app");
  assert.equal(payWay({ mode: "split", ojol: false }, false), "split");
  assert.equal(payWay({ mode: "qris", ojol: true }, true), "qris");
  assert.equal(payWay({ mode: "cash", ojol: false }, true), "app"); // became an ojol order
  assert.equal(payWay({ mode: "app", ojol: true }, false), "cash"); // is none any more
});

test("no PIN, name, phone number or address is written on the tablet", () => {
  const { customerId, ...kept } = keepPay(full);
  assert.equal(customerId, "c1");
  assert.deepEqual(kept, { way: full.way, cashPart: "7000", tendered: "100000", usePoints: true, voucherCode: "HEMAT5", billDiscount: "5000" });
  assert.equal(keepPay(NOTHING_TYPED), null);
});

// A field with a state of its own would stay when the next order comes.
test("the payment window writes only through typePay", () => {
  const src = readFileSync(new URL("../components/pos/SellScreen.tsx", import.meta.url), "utf8").replace(/\r/g, "");
  const from = src.indexOf("\n      {paying && (() => {");
  const sheet = src.slice(from, src.indexOf("\n      })()}", from));
  assert.ok(from > 0 && sheet.includes('id="tendered"') && sheet.includes("managerPinRef"));
  // These hold a message or the window itself, and openPay starts them afresh.
  const own = new Set(["setPaying", "setPinError", "setCustomerAttempted"]);
  assert.deepEqual([...new Set(sheet.match(/\bset[A-Z]\w*/g))].filter((s) => !own.has(s)), []);
});
