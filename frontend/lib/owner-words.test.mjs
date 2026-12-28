// node --test lib/owner-words.test.mjs
// Words an owner knows: no "bridge", no "token", and a kafe is a kafe in Indonesian.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { businessTypeStored, businessTypeWord } from "./business-type.ts";

const root = new URL("../", import.meta.url);
const sources = ["app", "components", "lib"].flatMap((dir) =>
  readdirSync(new URL(dir, root), { recursive: true })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => `${dir}/${f.replaceAll("\\", "/")}`),
);
const read = (f) => readFileSync(new URL(encodeURI(f).replace(/\[/g, "%5B").replace(/\]/g, "%5D"), root), "utf8");
/** Every text between quotes that is a sentence or a label: it has a capital or a space. */
const said = (code) => [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2]).filter((s) => /^[A-Z\p{Lu}]|\p{L} \p{L}/u.test(s));

test("no screen says bridge or token to a person", () => {
  assert.ok(sources.length > 100);
  const found = [];
  for (const f of sources)
    for (const s of said(read(f).replace(/^.*\/\/ an older server$\n?/gm, "").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")))
      if (/\bbridge\b|\btokens?\b/i.test(s.replace(/\$\{[^}]*\}/g, "")) && !/^Bearer |^(GET|POST)|[<>=;{]/.test(s)) found.push(`${f}: ${s}`);
  assert.deepEqual(found, []);
});

test("what kind of place it is, in the language of the reader, and stored as before", () => {
  assert.equal(businessTypeWord("cafe", false), "Kafe");
  assert.equal(businessTypeWord("cafe", true), "Cafe");
  assert.equal(businessTypeWord("warung", true), "Eatery");
  assert.equal(businessTypeWord("rumah makan", false), "rumah makan");
  for (const typed of ["Kafe", "Cafe"]) assert.equal(businessTypeStored(typed), "cafe");
  assert.equal(businessTypeStored("Kafe "), "Kafe ");
  assert.equal(businessTypeStored("rumah makan"), "rumah makan");
});
