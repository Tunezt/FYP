// node --test lib/printer.test.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
  resolve: (name, from, next) =>
    name === "@/lib/i18n"
      ? { url: "data:text/javascript,export const getActiveLang=()=>'id';", shortCircuit: true }
      : name.startsWith("@/")
        ? next(new URL(`../${name.slice(2)}.ts`, import.meta.url).href, from)
        : next(name, from),
});
const { bridgeAlert } = await import("./printer.ts");
const said = (state, detail, lang = "id") =>
  bridgeAlert({ printer: "kitchen", device: "tablet", state, detail, version: null, last_seen_at: "2026-12-29T01:00:00Z", silent: false }, lang);

// What the program at the café sends: bridge/print_bridge.py, `PrinterState(...)`.
test("a printer without paper says so once", () => {
  assert.equal(said("paper_out", "Kertas habis"), "Printer dapur: kertas habis.");
  assert.equal(said("paper_out", "Kertas habis", "en"), "Kitchen printer: out of paper.");
  assert.equal(said("cover_open", "Tutup printer terbuka"), "Printer dapur: tutup printer terbuka.");
  assert.equal(said("cover_open", "Tutup printer terbuka", "en"), "Kitchen printer: printer cover open.");
  assert.equal(said("paper_out", null), "Printer dapur: kertas habis.");
});

test("what the program adds to it stays", () => {
  assert.equal(said("offline", "Koneksi printer putus saat mencetak"), "Printer dapur: tidak terjangkau (Koneksi printer putus saat mencetak).");
  assert.equal(said("ready", ""), null);
});
