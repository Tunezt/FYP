// node --test lib/saves.test.mjs
// What the page calls a save without an answer, and the sentences it stands in:
// the real lib/api.ts against a server that is only a function here.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";

const I18N = "export const getActiveLang = () => globalThis.lang; export const translateApiError = (x) => x;";
registerHooks({
  resolve: (name, from, next) =>
    name === "@/lib/i18n" ? { url: `data:text/javascript,${encodeURIComponent(I18N)}`, shortCircuit: true }
      : name.startsWith("@/") ? next(new URL(`../${name.slice(2)}.ts`, import.meta.url).href, from)
        : next(name, from),
});
const box = new Map();
globalThis.localStorage = { getItem: (k) => box.get(k) ?? null, setItem: (k, v) => void box.set(k, v) };
globalThis.window = { dispatchEvent() {} };
const { nameOf, whatOf, whenAt } = await import("./saves.ts");
const { api, ApiError, endSaves, NoAnswer } = await import("./api.ts");

const plain = (s) => s.replace(/\u00a0/g, " ");
const named = (key, body, en = false) => plain(nameOf({ key, what: whatOf(body) }, en));

test("the name says kind, amount and reason", () => {
  const ice = { kind: "petty_cash", amount: 50000, reason: "es batu", category: "operasional", supplier_id: null };
  assert.equal(named("POST /pos/cash", ice), "Kas keluar Rp 50.000, es batu,");
  assert.equal(named("POST /pos/cash", ice, true), "Petty cash Rp 50,000, es batu,");
  assert.equal(named("POST /pos/cash", { ...ice, kind: "cash_in", reason: "receh" }), "Kas masuk Rp 50.000, receh,");
  assert.equal(named("POST /api/expenses", { amount: "50000", category: "gaji", description: "" }), "Pengeluaran Rp 50.000, gaji,");
  assert.equal(named("POST /pos/shift/close", { counted_cash: 500000, notes: null, shift_id: "x" }), "Tutup shift, uang dihitung Rp 500.000,");
  assert.equal(named("POST /pos/shift/open", { opening_float: 0 }), "Buka shift, modal Rp 0,");
  assert.equal(named("POST /api/customers/1/points/adjust", { points_delta: -20, notes: "salah hitung" }), "Perubahan poin -20, salah hitung,");
  assert.equal(named("PATCH /api/items/1", { name: "Kopi Susu", sell_price: 20000 }), "Perubahan, Kopi Susu,");
  assert.equal(named("POST /pos/print-jobs/1/reprint", undefined), "Cetak ulang");
});

test("never a PIN, never a phone number, and nothing else of what was typed", () => {
  assert.deepEqual(whatOf({ name: "Rina", pin: "9876", phone: "081234567890", role: "staff" }), { name: "Rina" });
  assert.deepEqual(whatOf({ manager_pin: "9876", note: "salah meja" }), { name: "salah meja" });
  assert.equal(whatOf({ pin: "9876" }), undefined);
  for (const phone of ["081234567890", "+62 812-3456-7890", "0812 3456 7890", "(0812) 34567890"])
    assert.doesNotMatch(whatOf({ reason: `bayar ${phone} kurir` }).name, /\d{3}/, phone);
  assert.equal(whatOf({ reason: "gula 25 kg, 2 karung" }).name, "gula 25 kg, 2 karung");
  assert.equal(whatOf({ reason: "x".repeat(200) }).name.length, 40);
});

// ── The sentences ───────────────────────────────────────────────────────────

const token = `x.${Buffer.from(JSON.stringify({ business_id: "b1", staff_id: "s1" })).toString("base64url")}.y`;
/** Every request goes through here: what the server answers, or null for no answer. */
let server;
const seen = [];
globalThis.fetch = async (url, o) => {
  const path = url.replace(/^http:\/\/[^/]+/, "");
  seen.push(`${o.method} ${path}`);
  const a = server(path, o);
  if (!a) throw new TypeError("Failed to fetch");
  const h = { "X-Once": "1", ...a.h };
  return { ok: (a.status ?? 200) < 300, status: a.status ?? 200, headers: { get: (k) => h[k] ?? null }, text: async () => JSON.stringify(a.body ?? {}) };
};
const AT = new Date(new Date().setHours(7, 45, 0, 0)).toISOString();
const cash = (amount) => api("/pos/cash", { token, body: { kind: "petty_cash", amount, reason: "es batu" } }).then(() => "ok", (e) => ((words = plain(e.message)), e));
let words = "";
beforeEach(async () => {
  box.clear();
  seen.length = 0;
  globalThis.lang = "id";
  box.set("wp_pos_token", token);
  globalThis.location = { pathname: "/kasir" };
  globalThis.document = { querySelector: () => ({}) };
  server = () => ({});
  await api("/pos/shift", { token }); // the server says that it knows references
});

const ended = (at, adds) => (path) => (path.endsWith("/end") ? { body: { at, adds, busy: false } } : {});

test("another amount after a lost answer: the first is named, and nothing is claimed about this one", async () => {
  server = () => null;
  await cash(50000);
  assert.match(words, /^Koneksi terputus, belum pasti tersimpan\. Tekan sekali lagi\./);
  const down = await cash(70000);
  assert.ok(down instanceof NoAnswer);
  assert.match(words, /^Isian ini belum disimpan\. Kas keluar Rp 50\.000, es batu, pukul \d\d\.\d\d belum pasti tersimpan, dan server belum bisa ditanya\./);
  server = ended(AT, true);
  const stop = await cash(70000);
  assert.ok(stop instanceof ApiError);
  assert.equal(words, "Kas keluar Rp 50.000, es batu, ternyata sudah tersimpan pukul 07.45. Isian yang sekarang belum. Kalau mau dicatat juga, tekan sekali lagi: jadi dua catatan.");
  assert.equal(seen.filter((x) => x === "POST /pos/cash").length, 1, "70.000 was never sent");
});

test("the same in English", async () => {
  globalThis.lang = "en";
  server = () => null;
  await cash(50000);
  await cash(70000);
  assert.match(words, /^This is not saved yet\. Petty cash Rp 50,000, es batu, at \d\d:\d\d may or may not have been saved/);
  server = ended(AT, true);
  await cash(70000);
  assert.equal(words, "Petty cash Rp 50,000, es batu, was saved after all, at 07:45. What is typed now was not. To record this too, tap once more: that makes two entries.");
});

test("a shift counted again: the count that is in the books is named", async () => {
  const close = (counted_cash) => api("/pos/shift/close", { token, body: { counted_cash, notes: null } }).catch((e) => (words = plain(e.message)));
  server = () => null;
  await close(500000);
  server = ended(AT, false);
  await close(480000);
  assert.equal(words, "Tutup shift, uang dihitung Rp 500.000, ternyata sudah tersimpan pukul 07.45. Isian yang sekarang tidak dicatat.");
});

test("the form closed while the page was asking: nothing is sent, and the words claim no more than that", async () => {
  const form = { isConnected: true };
  globalThis.document = { querySelector: () => (form.isConnected ? form : null) };
  server = () => null;
  await cash(50000);
  seen.length = 0;
  server = (path) => (path.endsWith("/end") && (form.isConnected = false), ended(null, false)(path));
  assert.ok((await cash(70000)) instanceof NoAnswer);
  assert.equal(words, "Formulirnya sudah ditutup, jadi isian ini tidak disimpan.");
  assert.deepEqual(seen.map((x) => x.split("/").at(-1)), ["end"], "only the question");
});

test("an older server cannot say: the first is named as uncertain, never as lost or stored", async () => {
  server = () => null;
  await cash(50000);
  server = (path) => (path.endsWith("/end") ? { status: 404, body: { detail: "Not Found" } } : {});
  await cash(70000);
  assert.match(words, /^Kas keluar Rp 50\.000, es batu, pukul \d\d\.\d\d belum pasti tersimpan\. Cek dulu daftarnya\. Kalau belum ada, tekan sekali lagi\.$/);
});

test("before the till takes a held table for over, its save is ended, also when another cashier pressed it", async () => {
  server = () => null;
  await api("/pos/open-orders/7", { token, method: "PUT", body: { rev: 1 } }).catch(() => {});
  const budi = `x.${Buffer.from(JSON.stringify({ business_id: "b1", staff_id: "s2" })).toString("base64url")}.y`;
  await assert.rejects(endSaves("PUT", "/pos/open-orders/7", budi), "nobody could be asked");
  server = ended(null, false);
  seen.length = 0;
  await endSaves("PUT", "/pos/open-orders/7", budi);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^POST \/pos\/once\/\w+\/end$/);
});

test("the question itself is no save, also about a payment", async () => {
  server = () => null;
  await api("/pos/orders/by-ref/abcdefgh/end", { token, method: "POST" }).catch(() => {});
  assert.equal(box.get("wp_once") ?? "[]", "[]");
});

test("the time says the day when it was not today", () => {
  assert.equal(whenAt(AT), "07.45");
  assert.match(whenAt("2026-01-05T02:00:00Z"), /^\d\d\.\d\d \(5 Jan\)$/);
});
