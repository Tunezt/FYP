// node --test lib/no-orange.test.mjs
// The owner's rule: no orange, amber, dark yellow or brown on any screen. Red is danger, pale
// red is medium, teal is fine, grey is information (see the top of app/globals.css).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const KINDS = new Set([".tsx", ".ts", ".jsx", ".js", ".mjs", ".css", ".svg", ".html"]);
const SKIP_DIRS = new Set(["node_modules", ".next", "out", "coverage"]);
/** The backdrops behind the dishes and the app icon: approved by the owner as they are. */
const ALLOWED = new Set(["components/DishPhoto.tsx", "app/icon.svg", "lib/no-orange.test.mjs"]);

const NAMES =
  "orange|darkorange|orangered|coral|lightcoral|tomato|salmon|darksalmon|lightsalmon|gold|goldenrod|darkgoldenrod|palegoldenrod|lightgoldenrodyellow|yellow|lightyellow|khaki|darkkhaki|brown|saddlebrown|rosybrown|sandybrown|chocolate|sienna|peru|tan|burlywood|wheat|moccasin|navajowhite|peachpuff|bisque|blanchedalmond|papayawhip|cornsilk|lemonchiffon";

/** Hue 12 to 62 and coloured enough to be seen as orange, yellow or brown. */
function isOrange(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), span = max - min;
  if (span <= 14) return false;
  const light = (max + min) / 510;
  const sat = span / 255 / (1 - Math.abs(2 * light - 1) || 1);
  const hue = 60 * (max === r ? ((g - b) / span + 6) % 6 : max === g ? (b - r) / span + 2 : (r - g) / span + 4);
  return hue >= 12 && hue <= 62 && sat > 0.25;
}

const degrees = (n, unit) => ((Number(n) * ({ turn: 360, rad: 180 / Math.PI, grad: 0.9 }[unit] ?? 1)) % 360 + 360) % 360;
const share = (s) => (s.endsWith("%") ? Number(s.slice(0, -1)) / 100 : Number(s));

/** Every orange in a piece of code, as it is written there. */
export function findOrange(code) {
  const found = [];
  const add = (m, hit) => hit && found.push({ at: m.index, text: m[0].trim() });
  // #abc, #abcd, #aabbcc, #aabbccdd
  for (const m of code.matchAll(/#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![0-9a-z_-])/gi)) {
    const h = m[1].length < 6 ? [...m[1]].map((c) => c + c).join("") : m[1];
    add(m, isOrange(...[0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))));
  }
  // rgb(1, 2, 3), rgb(1 2 3 / 50%), and Tailwind's rgb(1_2_3)
  for (const m of code.matchAll(/rgba?\(\s*([\d.]+%?)[\s,_]+([\d.]+%?)[\s,_]+([\d.]+%?)/gi))
    add(m, isOrange(...m.slice(1, 4).map((v) => (v.endsWith("%") ? share(v) * 255 : Number(v)))));
  for (const m of code.matchAll(/hsla?\(\s*(-?[\d.]+)(deg|rad|grad|turn)?[\s,_]+([\d.]+%?)[\s,_]+([\d.]+%?)/gi)) {
    const [h, s, l] = [degrees(m[1], m[2]), Number.parseFloat(m[3]) / 100, Number.parseFloat(m[4]) / 100];
    const f = (n) => { const k = (n + h / 30) % 12; return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
    add(m, isOrange(f(0), f(8), f(4)));
  }
  // In OKLCH the same colours run from about 38 (burnt orange) to 110 (yellow).
  for (const m of code.matchAll(/oklch\(\s*[\d.]+%?[\s_]+([\d.]+%?)[\s_]+(-?[\d.]+)(deg|rad|grad|turn)?/gi)) {
    const h = degrees(m[2], m[3]), c = m[1].endsWith("%") ? share(m[1]) * 0.4 : Number(m[1]);
    add(m, h >= 38 && h <= 110 && c > 0.035);
  }
  // amber-500, bg-orange-100/50, from-yellow-300
  for (const m of code.matchAll(/(?<![a-z0-9])(?:amber|orange|yellow)-(?:950|[1-9]00|50)(?![0-9])/gi)) add(m, true);
  // Colour names, only where a colour is written: "brown sugar" on the menu is not one.
  for (const m of code.matchAll(new RegExp(`(?:color|background|background-image|backgroundImage|backgroundColor|fill|stroke|border|outline|shadow|boxShadow|borderColor|stopColor|stop-color|--[\\w-]+)["']?\\s*[:=]\\s*[{\\[("'\`]*[^;"'\`}\\n]*?\\b(?:${NAMES})\\b(?!-)`, "gi"))) add(m, true);
  for (const m of code.matchAll(new RegExp(`\\[(?:color:)?(?:${NAMES})\\]`, "gi"))) add(m, true);
  return found;
}

function* files(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* files(join(dir, e.name));
    } else if (KINDS.has(extname(e.name))) yield join(dir, e.name);
  }
}

test("the screens have no orange, amber, dark yellow or brown", () => {
  const hits = [];
  let read = 0;
  for (const file of files(ROOT)) {
    const name = relative(ROOT, file).replaceAll("\\", "/");
    if (ALLOWED.has(name)) continue;
    read += 1;
    const code = readFileSync(file, "utf8");
    for (const { at, text } of findOrange(code)) hits.push(`${name}:${code.slice(0, at).split("\n").length} ${text}`);
  }
  assert.ok(read > 50, `only ${read} files were read: the test is looking in the wrong place`);
  assert.deepEqual(hits, [], "Use the status colours in app/globals.css (--bad-fill, --warn, --good, --fill) instead.");
});

test("the search sees every way of writing one", () => {
  for (const code of [
    "color: #855018;", "background:#b776211c", "#fa0", "#fa08", "#ffefd2", "color: #8B4513;", "rgba(230, 154, 31, 0.4)", "rgb(230 154 31 / 40%)", "shadow-[0_0_4px_rgb(230_154_31)]",
    "hsl(38 90% 50%)", "hsl(38, 90%, 50%)", "oklch(0.7 0.15 70)", "oklch(70% 0.15 70deg)", 'className="bg-amber-500"', "hover:text-orange-100", "from-yellow-300/50", "dark:border-amber-950",
    "color: orange;", 'style={{ color: "brown" }}', 'fill="goldenrod"', "border: 1px solid chocolate", "bg-[orange]", "--warn: darkorange",
  ])
    assert.ok(findOrange(code).length > 0, `not seen: ${code}`);
});

test("the search leaves our own colours and the menu's words alone", () => {
  for (const code of [
    "color: #1f5753", "#259c94", "#b3261e", "#c4302b", "#8f1d1d", "#fde0e0", "#fbdada", "#dd6464", "#ffb4b4", "#18191d", "#eef0f3", "#fff", "#0002", "rgba(12, 14, 17, 0.28)", "hsl(176 47% 23%)", "oklch(0.4 0.05 190)",
    '<path d="M24 24 5 12" />', '"Es Kopi Gula Aren, brown sugar"', 'name: "Orange Squash"', 'title="Chocolate Croissant"', "href=\"#fade\"", "yellow-page",
  ])
    assert.deepEqual(findOrange(code), [], `wrongly seen: ${code}`);
});
