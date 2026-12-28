// node --test lib/earlier-day.test.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

process.env.TZ = "America/New_York"; // a tablet set to the wrong side of the world
registerHooks({
  resolve: (name, from, next) =>
    name === "@/lib/i18n"
      ? { url: "data:text/javascript,export const getActiveLang=()=>'id';", shortCircuit: true }
      : name.startsWith("@/")
        ? next(new URL(`../${name.slice(2)}.ts`, import.meta.url).href, from)
        : next(name, from),
});
const { isEarlierDay, setCafeClock } = await import("./cafe-clock.ts");
const { shiftSpan, weekdayLabel } = await import("./dates.ts");
const { eachSlip, oldSlips } = await import("./old-slips.ts");
setCafeClock({ timezone: "Asia/Makassar", day_start_hour: 4 });
const wita = (at) => new Date(`2026-12-${at}:00+08:00`);

test("a shift of the 24th is of an earlier day on the 29th, and is called by its day and hour", () => {
  assert.equal(isEarlierDay(wita("24T11:44").toISOString(), 4, wita("29T07:30")), true);
  assert.equal(weekdayLabel(wita("24T11:44"), undefined, "id"), "Kamis, 24 Des");
});

test("an evening that goes on past midnight is one shift, until the hour the café's day starts", () => {
  const evening = wita("28T17:00").toISOString();
  assert.equal(isEarlierDay(evening, 4, wita("29T00:30")), false);
  assert.equal(isEarlierDay(evening, 4, wita("29T03:59")), false);
  assert.equal(isEarlierDay(evening, 4, wita("29T04:00")), true);
  // Opened after midnight it is still of the night before.
  assert.equal(isEarlierDay(wita("29T00:15").toISOString(), 4, wita("29T08:00")), true);
  // A café that keeps to the calendar.
  assert.equal(isEarlierDay(evening, 0, wita("29T00:30")), true);
});

test("a server that does not say when the day starts makes nobody forgetful", () => {
  assert.equal(isEarlierDay(wita("24T11:44").toISOString(), undefined, wita("29T07:30")), false);
  assert.deepEqual(oldSlips([{ id: "a", status: "held", created_at: wita("24T11:44").toISOString() }], undefined, wita("29T07:30")), []);
});

test("Keuangan says so when a shift ended on another day", () => {
  const span = (from, to, lang) => shiftSpan(wita(from), to && wita(to), "Asia/Makassar", 4, wita("29T12:00"), lang);
  assert.equal(span("24T11:44", "29T07:30", "id"), "24 Des · 11.44 – Hari ini · 07.30");
  assert.equal(span("24T11:44", "27T07:30", "en"), "24 Dec · 11:44 – 27 Dec · 07:30");
  assert.equal(span("28T17:00", "29T00:40", "id"), "Kemarin · 17.00–00.40"); // one evening
  assert.equal(span("29T07:30", null, "id"), "Hari ini · 07.30");
});

test("only slips of earlier days that wait for a person go together, oldest first", () => {
  const slip = (id, status, at) => ({ id, status, created_at: wita(at).toISOString() });
  const queue = [
    slip("today", "held", "29T08:00"),
    slip("late", "held", "28T21:00"),
    slip("night", "failed", "29T01:00"),
    slip("first", "held", "24T18:20"),
    slip("paper?", "uncertain", "24T18:21"),
    slip("going", "sending", "24T18:22"),
    slip("let through", "pending", "24T18:23"),
  ];
  assert.deepEqual(oldSlips(queue, 4, wita("29T10:00")).map((s) => s.id), ["first", "late", "night"]);
});

test("every slip once; when the line goes down the rest is left for the next press", async () => {
  const ids = Array.from({ length: 22 }, (_, i) => `s${i}`);
  const seen = [];
  let shown = 0;
  const all = await eachSlip(ids, async (id) => void seen.push(id), (n) => (shown = n));
  assert.deepEqual([seen.sort(), all.left, shown], [[...ids].sort(), [], 22]);

  const stored = [];
  const down = await eachSlip(
    ids,
    async (id) => {
      await null;
      if (stored.length >= 5) throw new Error("no line");
      stored.push(id);
    },
    () => {}
  );
  assert.equal(down.error.message, "no line");
  assert.deepEqual([...stored, ...down.left].sort(), [...ids].sort());
  assert.equal(new Set(down.left).size, 17);
});
