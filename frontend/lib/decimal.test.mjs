// node --test lib/decimal.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { editDecimal, isDoubtful, isUnclear, pasteRupiah, readDecimal, readRupiah, settleDecimal, showDecimal, twoReadings } from "./decimal.ts";

const UNCLEAR = "ga jelas";

/** Pasted in one go, then the box is left. */
const paste = (text, kind, lang) => {
  const { value } = readDecimal(text, kind, lang);
  return value === null ? UNCLEAR : settleDecimal(value);
};

/** Typed key by key at the end of the box, then the box is left. */
const type = (keys, kind, lang, start = "") => {
  let value = start;
  for (const key of keys) {
    const next = editDecimal(value, showDecimal(value, kind, lang) + key, key, kind, lang);
    if (next !== null) value = next;
  }
  value = settleDecimal(value);
  return { sent: isUnclear(value) ? UNCLEAR : value, shown: showDecimal(value, kind, lang) };
};

//        text          jumlah ID   jumlah EN   harga ID     harga EN
const TABLE = [
  ["2,5", "2.5", "2.5", "2.5", UNCLEAR],
  ["2.5", "2.5", "2.5", UNCLEAR, "2.5"],
  ["9,784", "9.784", "9.784", UNCLEAR, "9784"],
  ["9.784", "9.784", "9.784", "9784", UNCLEAR],
  ["0,5", "0.5", "0.5", "0.5", UNCLEAR],
  [",5", "0.5", "0.5", "0.5", UNCLEAR],
  ["1.234,5", UNCLEAR, UNCLEAR, "1234.5", UNCLEAR],
  ["1,234.5", UNCLEAR, UNCLEAR, UNCLEAR, "1234.5"],
  ["", "", "", "", ""],
  ["145.666,67", UNCLEAR, UNCLEAR, "145666.67", UNCLEAR],
  ["145,666.67", UNCLEAR, UNCLEAR, UNCLEAR, "145666.67"],
  ["145666", "145666", "145666", "145666", "145666"],
  ["12 kg", UNCLEAR, UNCLEAR, UNCLEAR, UNCLEAR],
  ["1.2.3", UNCLEAR, UNCLEAR, UNCLEAR, UNCLEAR],
  [",", UNCLEAR, UNCLEAR, UNCLEAR, UNCLEAR],
];

for (const [text, qtyId, qtyEn, priceId, priceEn] of TABLE) {
  test(`ditempel "${text}"`, () => {
    assert.equal(paste(text, "quantity", "id"), qtyId, "jumlah, Indonesia");
    assert.equal(paste(text, "quantity", "en"), qtyEn, "jumlah, Inggris");
    assert.equal(paste(text, "price", "id"), priceId, "harga, Indonesia");
    assert.equal(paste(text, "price", "en"), priceEn, "harga, Inggris");
  });
}

test("harga yang ditempel bareng Rp", () => {
  assert.equal(paste("Rp 25.000", "price", "id"), "25000");
  assert.equal(paste("Rp 25,000", "price", "en"), "25000");
});

test("jumlah yang diketik: titik dan koma sama aja, layar ikut bahasa", () => {
  for (const keys of ["9.5", "9,5"]) {
    assert.deepEqual(type(keys, "quantity", "id"), { sent: "9.5", shown: "9,5" });
    assert.deepEqual(type(keys, "quantity", "en"), { sent: "9.5", shown: "9.5" });
  }
  assert.deepEqual(type(",5", "quantity", "id"), { sent: "0.5", shown: "0,5" });
  assert.deepEqual(type("2,", "quantity", "id"), { sent: "2", shown: "2" });
  assert.deepEqual(type("9,784", "quantity", "id"), { sent: "9.784", shown: "9,784" });
  assert.deepEqual(type("1,2,5", "quantity", "id"), { sent: "1.25", shown: "1,25" }, "koma kedua ditolak");
  assert.deepEqual(type("1,2345", "quantity", "id"), { sent: "1.234", shown: "1,234" }, "paling banyak tiga angka");
  assert.deepEqual(type("007", "quantity", "id"), { sent: "7", shown: "7" });
  assert.deepEqual(type("1a2", "quantity", "id"), { sent: "12", shown: "12" });
});

test("harga yang diketik: ribuan muncul sendiri, boleh juga diketik", () => {
  assert.deepEqual(type("145666,67", "price", "id"), { sent: "145666.67", shown: "145.666,67" });
  assert.deepEqual(type("145.666,67", "price", "id"), { sent: "145666.67", shown: "145.666,67" });
  assert.deepEqual(type("145666.67", "price", "en"), { sent: "145666.67", shown: "145,666.67" });
  assert.deepEqual(type("145,666.67", "price", "en"), { sent: "145666.67", shown: "145,666.67" });
  assert.deepEqual(type("1.250.000", "price", "id"), { sent: "1250000", shown: "1.250.000" });
});

test("harga dengan tanda yang salah ga diam-diam jadi 10 atau 100 kali", () => {
  assert.equal(type("2.5", "price", "id").sent, UNCLEAR);
  assert.equal(type("145666.67", "price", "id").sent, UNCLEAR);
  assert.equal(type("2,5", "price", "en").sent, UNCLEAR);
  assert.deepEqual(type("145.666,67", "price", "en"), { sent: UNCLEAR, shown: "145.666,67" }, "ga ada angka yang ilang");
  assert.deepEqual(type("145,666.67", "price", "id"), { sent: UNCLEAR, shown: "145,666.67" }, "ga ada angka yang ilang");
});

test("yang ga jelas tetap ga jelas sampai dibenerin, dan ga pernah jadi angka", () => {
  const held = editDecimal("", "1.234,5", "1.234,5", "quantity", "id");
  assert.equal(held, "?1.234,5");
  assert.ok(Number.isNaN(Number(held)));
  const cut = editDecimal(held, "1.234", "", "quantity", "id");
  assert.equal(cut, "?1.234");
  assert.equal(editDecimal(cut, "1234", "", "quantity", "id"), "1234");
  assert.ok(Number.isNaN(Number(editDecimal("", "9,78456", "9,78456", "quantity", "id"))));
});

test("buka lalu simpan ga ngubah angkanya", () => {
  for (const lang of ["id", "en"])
    for (const kind of ["quantity", "price"])
      for (const value of ["9.784", "0", "0.5", "12500", "145666.67", "-3", "999999999.99", ""]) {
        assert.equal(settleDecimal(value), value);
        if (value.startsWith("-") || (kind === "price" && value === "9.784")) continue;
        assert.equal(paste(showDecimal(value, kind, lang), kind, lang), value, `${kind} ${lang} ${value}`);
      }
});

test("harga dengan ribuan gaya sebelah ga jadi 12,50", () => {
  assert.equal(paste("12,500", "price", "id"), UNCLEAR);
  assert.equal(paste("12.500", "price", "en"), UNCLEAR);
  assert.equal(paste("12.500", "price", "id"), "12500");
  assert.equal(paste("0,500", "price", "id"), "0.50");
});

test("rupiah yang ditempel di kotak uang", () => {
  for (const [text, want] of [
    ["12.500", 12500], ["12,500", 12500], ["12.500,50", 12501], ["12,500.00", 12500], ["Rp 12.500", 12500], ["Rp12.500,-", 12500],
    ["12500", 12500], ["12500,00", 12500], ["1.250.000", 1250000], ["1.250.000,00", 1250000], ["12 500", 12500], ["12.50.0", null], ["12rb", null], ["", null],
  ])
    assert.equal(readRupiah(text), want, text);
});

test("rupiah yang ga diterima bilang kenapa", () => {
  for (const [text, max, digits, trouble] of [
    ["Rp 12.500,00", 10, "12500", null], ["12rb", 10, null, "unclear"], ["12.50.0", 10, null, "unclear"],
    ["12.345.678.901", 10, null, "size"], ["12345678901", 10, null, "size"], ["1.000.000.000", 9, null, "size"], ["000012500", 6, "12500", null],
  ])
    assert.deepEqual(pasteRupiah(text, max), { digits, trouble }, text);
});

test("a thousand typed with a dot is never read in silence", () => {
  for (const [typed, read, thousands] of [
    ["1.500", "1.5", "1500"],
    ["1,500", "1.5", "1500"],
    ["12.000", "12", "12000"],
    ["2,250", "2.25", "2250"],
    ["1.505", "1.505", "1505"],
  ]) {
    for (const lang of ["id", "en"]) {
      const { sent } = type(typed, "quantity", lang);
      assert.deepEqual(twoReadings(sent), { read, thousands }, typed);
      assert.equal(isDoubtful(sent, "pcs"), true, typed);
      assert.equal(isDoubtful(sent, "kg"), false, typed);
    }
  }
  for (const typed of ["1500", "1,5", "1,50", "12", "0,500", "0.125", "", "12.0"]) {
    assert.equal(twoReadings(type(typed, "quantity", "id").sent), null, typed);
  }
});

test("only whole pieces wait for a clear number, and never what was there already", () => {
  for (const unit of ["pcs", "Porsi", " botol ", "btl.", "dus", "cup"]) assert.equal(isDoubtful("1.500", unit), true, unit);
  for (const unit of ["kg", "g", "liter", "ml", "ons", ""]) assert.equal(isDoubtful("1.500", unit), false, unit);
  assert.equal(isDoubtful("1.505", "pcs", "1.505"), false);
  assert.equal(isDoubtful("1.505", "pcs", "1505"), true);
});
