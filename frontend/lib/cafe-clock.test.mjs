// TZ=America/New_York node --test lib/cafe-clock.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.TZ = "America/New_York"; // a phone set to the wrong side of the world
const { cafeBusinessDay, cafeDay, cafeHour, cafeZone, fromCafeTime, setCafeClock } = await import("./cafe-clock.ts");

test("before the café is known the device's own clock is used", () => {
  assert.equal(cafeZone(), undefined);
  assert.equal(cafeDay(new Date("2026-12-27T16:30:00Z")), "2026-12-27");
  assert.equal(fromCafeTime("2026-12-27T19:00").toISOString(), "2026-12-28T00:00:00.000Z");
});

test("a paper sale typed around midnight lands on the café's day and hour", () => {
  setCafeClock({ timezone: "Asia/Makassar" });
  assert.equal(fromCafeTime("2026-12-28T00:15").toISOString(), "2026-12-27T16:15:00.000Z");
  assert.equal(cafeDay(new Date("2026-12-27T16:15:00Z")), "2026-12-28");
  assert.equal(cafeHour(new Date("2026-12-27T16:15:00Z")), 0);
  setCafeClock({ timezone: "Asia/Jakarta" });
  assert.equal(cafeDay(new Date("2026-12-27T16:15:00Z")), "2026-12-27");
  assert.equal(fromCafeTime("2026-12-28T00:15").toISOString(), "2026-12-27T17:15:00.000Z");
});

test("a café that closes after midnight is still on yesterday's day", () => {
  setCafeClock({ timezone: "Asia/Makassar", day_start_hour: 4 });
  assert.equal(cafeBusinessDay(new Date("2026-12-27T16:15:00Z")), "2026-12-27");
  assert.equal(cafeBusinessDay(new Date("2026-12-27T20:15:00Z")), "2026-12-28");
});

test("an older server or an unknown zone changes nothing", () => {
  setCafeClock({});
  setCafeClock({ timezone: "Mars/Olympus" });
  setCafeClock(null);
  assert.equal(cafeZone(), "Asia/Makassar");
});
