// node --test lib/first-days.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { averageWithToday, completedAverage, firstSteps } from "./first-days.ts";

const day = (revenue, before = false) => ({ date: "2026-12-28", revenue, transactions: 1, before_first_sale: before });
const empty = Array.from({ length: 28 }, () => day(0, true));

test("a café of two days is divided by two, not by thirty", () => {
  const points = [...empty, day(300_000), day(100_000)];
  assert.equal(averageWithToday(points), 200_000);
  assert.equal(completedAverage(points), null); // one full day is no average: only the number above is shown
});

test("a café of four days: three full days, and four with today", () => {
  const points = [...empty.slice(2), day(300_000), day(0), day(150_000), day(50_000)];
  assert.equal(completedAverage(points), 150_000); // a day without a sale after the first one counts
  assert.equal(averageWithToday(points), 125_000);
});

test("a café that has sold for thirty days keeps its numbers, also from an older server", () => {
  const month = Array.from({ length: 30 }, (_, i) => day(i * 10_000));
  const old = month.map(({ date, revenue, transactions }) => ({ date, revenue, transactions }));
  const total = month.reduce((s, p) => s + p.revenue, 0);
  for (const points of [month, old]) {
    assert.equal(averageWithToday(points), total / 30);
    assert.equal(completedAverage(points), (total - 290_000) / 29);
  }
});

test("nothing sold yet: no average at all", () => {
  assert.equal(averageWithToday(empty), null);
  assert.equal(completedAverage(empty), null);
});

test("the first steps count what is done, until the first sale", () => {
  const new_ = { ever_sold: false, till_opened: false, today_revenue: 0, month_net: 0 };
  const has = (items, staff) => ({ items, staff, revenue: 0 });
  assert.deepEqual(firstSteps(new_, has(0, 0)), [false, false, false]);
  assert.deepEqual(firstSteps({ ...new_, month_net: -50_000 }, has(3, 0)), [true, false, false]); // a cost is no sale
  assert.deepEqual(firstSteps(new_, has(3, 2)), [true, false, false]); // staff, but nobody at the till yet
  assert.deepEqual(firstSteps({ ...new_, till_opened: true }, has(0, 0)), [false, false, false]);
  assert.deepEqual(firstSteps({ ...new_, till_opened: true }, has(3, 2)), [true, true, false]);
  assert.equal(firstSteps({ ...new_, ever_sold: true, till_opened: true }, has(3, 2)), null);
});

test("an older server: the list as it was", () => {
  const old = { today_revenue: 0, month_net: 0 };
  assert.deepEqual(firstSteps(old, { items: 0, staff: 1, revenue: 0 }), [false, false, false]);
  assert.equal(firstSteps(old, { items: 1, staff: 1, revenue: 0 }), null);
  assert.equal(firstSteps(old, { items: 0, staff: 1, revenue: 5 }), null);
});
