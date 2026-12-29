// node --test lib/sales-days.test.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

process.env.TZ = "America/New_York"; // a laptop set to the wrong side of the world
registerHooks({
  resolve: (name, from, next) =>
    name === "@/lib/i18n"
      ? { url: "data:text/javascript,export const getActiveLang=()=>'id';", shortCircuit: true }
      : name.startsWith("@/")
        ? next(new URL(`../${name.slice(2)}.ts`, import.meta.url).href, from)
        : next(name, from),
});
const { salesDays, takenOffSum } = await import("./sales-days.ts");

const wita = (at) => new Date(`2026-09-${at}:00+08:00`).toISOString();
const sale = (id, at, total = "15000", status = "completed") => ({ id, sold_at: wita(at), total, status });
const bill = (id, at, total = "35000") => ({ id, cancelled_at: wita(at), total, taken_off: [] });
const days = (page) => salesDays(page, "Asia/Makassar", 4, "id");
const ids = (day) => day.rows.map((e) => (e.order ?? e.bill).id);

test("a bill cancelled before payment stands between the sales of its day, and in no figure", () => {
  const [day, ...rest] = days({
    total: 2,
    rows: [sale("late", "10T21:00"), sale("early", "10T09:00")],
    cancelled: [bill("gone", "10T12:00")],
    cancelled_total: 1,
  });
  assert.deepEqual([ids(day), day.count, day.total, rest.length], [["late", "gone", "early"], 2, 30000, 0]);
});

test("the day is the café's: 03.59 still belongs to the evening before", () => {
  const list = days({ total: 1, rows: [sale("evening", "10T22:00")], cancelled: [bill("night", "11T03:59"), bill("morning", "11T04:00")] });
  assert.deepEqual(list.map((d) => [d.key, ids(d)]), [["2026-09-11", ["morning"]], ["2026-09-10", ["night", "evening"]]]);
});

test("the head of a day says the whole day, also when only its cancelled bill is on this page", () => {
  const [day] = days({ total: 90, rows: [sale("older", "09T20:00")], cancelled: [bill("gone", "10T08:00")], days: { "2026-09-10": { count: 7, total: "210000" }, "2026-09-09": { count: 1, total: "15000" } } });
  assert.deepEqual([day.key, day.count, day.total], ["2026-09-10", 7, 210000]);
});

test("voided bills are no sale, and a day with only a refund is there", () => {
  const list = days({
    total: 2,
    rows: [sale("a", "10T12:00"), sale("b", "10T11:00", "20000", "voided")],
    days: { "2026-09-11": { count: 0, total: "-5000" }, "2026-09-10": { count: 2, total: "15000" } },
    day_details: { "2026-09-11": { voided: 0, refunded_earlier: "5000" }, "2026-09-10": { voided: 1, refunded_earlier: "0" } },
  });
  assert.deepEqual(list.map((d) => [d.key, d.count, d.total, d.givenBack, d.rows.length]), [["2026-09-11", 0, -5000, 5000, 0], ["2026-09-10", 1, 15000, 0, 2]]);
});

test("an older server sends neither days nor cancelled bills", () => {
  const [day] = days({ total: 2, rows: [sale("a", "10T12:00"), sale("b", "10T11:00", "20000", "voided")] });
  assert.deepEqual([day.count, day.total, day.givenBack], [2, 15000, 0]);
  assert.deepEqual([days(null), days(undefined)], [[], []]);
});

test("items cancelled off a paid bill are counted as cups and added up", () => {
  const off = (quantity, line_total) => ({ name: "Roti", quantity, line_total, modifiers: [] });
  assert.deepEqual(takenOffSum([off("3.000", "105000"), off("0.500", "20000.00")]), { items: 4, total: 125000 });
  assert.equal(takenOffSum([]), null);
  assert.equal(takenOffSum(undefined), null); // an older server
});
