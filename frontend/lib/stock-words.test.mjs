// node --test lib/stock-words.test.mjs
// The stock page writes an amount as the warnings of the server do
// (backend/app/services/velocity.py: stock_text and the "pakai .../hari").
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
  resolve: (name, context, next) =>
    name === "@/lib/i18n" ? { url: "data:text/javascript,export const getActiveLang = () => 'id'", shortCircuit: true } : next(name, context),
});
const { formatQty, formatUsage } = await import("./format.ts");

test("a small amount of an ingredient does not read as more than it is", () => {
  assert.deepEqual(["0.035", "0.1", "0.285", "2.100", "12.5", "0", "-0.020"].map((n) => formatQty(n, "id")), ["0,035", "0,1", "0,29", "2,1", "12,5", "0", "-0,02"]);
  assert.equal(formatQty("0.035", "en"), "0.035");
});

test("used per day: one decimal, and under 1 the digits that say something", () => {
  assert.deepEqual([3.9, 12, 1.25, 0.278, 0.028, 0.003, 0].map((n) => formatUsage(n, "id")), ["3,9", "12", "1,3", "0,28", "0,028", "0,003", "0"]);
  assert.equal(formatUsage(0.278, "en"), "0.28");
});
