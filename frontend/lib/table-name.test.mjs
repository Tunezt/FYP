// node --test lib/table-name.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { bareTable } from "./table-name.ts";

// The same cases as backend/tests/test_table_names.py.
const CASES = [
  ["7", "7"],
  ["Meja 7", "7"],
  ["MEJA7", "7"],
  ["table 7", "7"],
  ["Meja: 7", "7"],
  ["Tablet 1", "Tablet 1"],
  ["Mejane Budi", "Mejane Budi"],
  [" Teras 2 ", "Teras 2"],
  ["Meja", ""],
  [null, ""],
  [undefined, ""],
];

test("only the word itself is taken off a table's name", () => {
  for (const [typed, name] of CASES) assert.equal(bareTable(typed), name, String(typed));
});
