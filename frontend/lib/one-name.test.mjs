// node --test lib/one-name.test.mjs
// The product has one name and one logo in both languages.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const sources = ["app", "components", "lib", "public"].flatMap((dir) =>
  readdirSync(new URL(dir, root), { recursive: true })
    .filter((f) => /\.(tsx?|css|svg|webmanifest)$/.test(f))
    .map((f) => `${dir}/${f.replaceAll("\\", "/")}`),
);

test("no screen calls the product anything but Poernama", () => {
  assert.ok(sources.length > 100);
  const old = sources.filter((f) => /cafe ?hub/i.test(readFileSync(new URL(encodeURI(f).replace(/\[/g, "%5B").replace(/\]/g, "%5D"), root), "utf8")));
  assert.deepEqual(old, []);
});
