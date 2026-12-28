// "Copied" may only be said when it is true: node --test lib/copy.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

import { copyText } from "./copy.ts";

function browser({ clipboard, old }) {
  const page = { boxes: 0, focused: false };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard } });
  globalThis.document = {
    activeElement: { focus: () => (page.focused = true) },
    body: { append: () => (page.boxes += 1) },
    createElement: () => ({ style: {}, select() {}, setSelectionRange() {}, remove: () => (page.boxes -= 1) }),
    execCommand: old,
  };
  return page;
}

const refuse = { writeText: () => Promise.reject(new Error("NotAllowedError")) };

test("the new way works", async () => {
  let got = "";
  browser({ clipboard: { writeText: async (x) => void (got = x) }, old: () => assert.fail("not needed") });
  assert.equal(await copyText("struk"), true);
  assert.equal(got, "struk");
});

test("refused or missing: the old way, and the page is left as it was", async () => {
  for (const clipboard of [refuse, undefined]) {
    const page = browser({ clipboard, old: () => true });
    assert.equal(await copyText("struk"), true);
    assert.deepEqual(page, { boxes: 0, focused: true });
  }
});

test("neither works: it says so", async () => {
  for (const old of [() => false, () => { throw new Error("blocked"); }]) {
    const page = browser({ clipboard: refuse, old });
    assert.equal(await copyText("struk"), false);
    assert.deepEqual(page, { boxes: 0, focused: true });
  }
});
