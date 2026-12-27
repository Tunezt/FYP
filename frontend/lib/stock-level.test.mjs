// node --test lib/stock-level.test.mjs
// The same rule as the server's `stock_severity` (backend/tests/test_stock_warnings.py).
import assert from "node:assert/strict";
import { test } from "node:test";
import { byStockUrgency, stockLevel } from "./types.ts";

const item = (over) => ({
  name: "Roti", current_stock: "10", days_remaining: null, delivery_days: 7, below_reorder_threshold: false, ...over,
});

test("as red as it is urgent", () => {
  const level = (days) => stockLevel(item({ days_remaining: days }));
  assert.deepEqual([0, 0.4, 1, 1.1, 2.6, 3, 4.7, 7, 20].map(level), ["high", "high", "high", "medium", "medium", "medium", "medium", null, null]);
  assert.equal(stockLevel(item({ current_stock: "0" })), "high");
  assert.equal(stockLevel(item({ current_stock: "-2", below_reorder_threshold: true })), "high");
  assert.equal(stockLevel(item({ below_reorder_threshold: true })), "medium");
  assert.equal(stockLevel(item({})), null);
  assert.equal(stockLevel(item({ made_to_order: true, current_stock: "0", servings_left: 5 })), null);
  assert.equal(stockLevel(item({ made_to_order: true, current_stock: "0", servings_left: 0 })), "high");
});

test("what is out is on top, whatever its unit", () => {
  const list = [
    item({ name: "dua hari", days_remaining: 2, current_stock: "1" }),
    item({ name: "minuman", made_to_order: true, current_stock: "0", servings_left: 0 }),
    item({ name: "susu habis", current_stock: "0", days_remaining: null }),
    item({ name: "setengah hari", current_stock: "40", days_remaining: 0.5 }),
  ];
  assert.deepEqual(list.sort(byStockUrgency).map((i) => i.name), ["setengah hari", "susu habis", "minuman", "dua hari"]);
});
