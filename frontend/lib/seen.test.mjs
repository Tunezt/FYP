// node --test lib/seen.test.mjs
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";

registerHooks({
  resolve: (name, from, next) =>
    name === "@/lib/i18n"
      ? { url: "data:text/javascript,export const getActiveLang=()=>'id';export const translateApiError=(x)=>x;", shortCircuit: true }
      : name.startsWith("@/")
        ? next(new URL(`../${name.slice(2)}.ts`, import.meta.url).href, from)
        : next(name, from),
});
const { api } = await import("./api.ts");

let asked, answer;
globalThis.fetch = async (url, how) => {
  asked.push(how.headers);
  return answer();
};
const board = (tag) => () => new Response('{"tickets":[1]}', { status: 200, headers: tag ? { ETag: tag } : {} });
beforeEach(() => (asked = []));

test("an answer that did not change comes back as the same object, without being sent", async () => {
  const seen = { current: null };
  answer = board('"a"');
  const first = await api("/x", { seen });
  assert.equal(asked[0]["If-None-Match"], undefined);
  answer = () => new Response(null, { status: 304, headers: { ETag: '"a"' } });
  assert.equal(await api("/x", { seen }), first);
  assert.equal(asked[1]["If-None-Match"], '"a"');
  answer = board('"b"');
  assert.notEqual(await api("/x", { seen }), first);
  assert.equal(seen.current.tag, '"b"');
});

test("an older server gives no mark: nothing is sent back, and an old mark is forgotten", async () => {
  const seen = { current: { tag: '"a"', data: {} } };
  answer = board(null);
  await api("/x", { seen });
  await api("/x", { seen });
  assert.equal(asked[1]["If-None-Match"], undefined);
});

test("a question carries no header that makes the browser ask for permission first", async () => {
  answer = board(null);
  await api("/x");
  assert.deepEqual(asked[0], {});
});
