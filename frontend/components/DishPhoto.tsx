/** A cut-out food photo standing on its own bright two-colour backdrop.
 *
 *  <DishPhoto name={item.name} className="h-11 w-11 rounded-xl" />
 *
 *  The picture is matched from the item's name alone. It fills whatever box
 *  `className` (or `style`) gives it, so the box must have a real width and
 *  height. When no photo truly shows that item, a drawn glyph stands on the
 *  colour instead: another dish's photo is never borrowed.
 *
 *  Photos live in public/dishes in three sizes; the browser picks the smallest
 *  one that is still sharp. No hooks here, so it works in any component. */

type Photo = { h: number; base: number; cx: number; ar: number; wide: number; stock?: boolean };

/** Where the object sits inside its file, as shares of the file: its height,
 *  the line it stands on, its centre; the file's own ratio; and the object's
 *  width against its height. Measured when the files were cut. */
const PHOTOS = {
  americano: { h: 0.8899, base: 0.9077, cx: 0.3803, ar: 1.6854, wide: 0.7572 },
  arabica: { h: 0.9073, base: 0.9254, cx: 0.3803, ar: 2.6694, wide: 1.1763 },
  cappuccino: { h: 0.9073, base: 0.9254, cx: 0.3802, ar: 2.8347, wide: 1.2495 },
  croissant: { h: 0.9141, base: 0.9324, cx: 0.3803, ar: 3.2336, wide: 1.4144 },
  matcha: { h: 0.8899, base: 0.9077, cx: 0.3801, ar: 1.6698, wide: 0.7504 },
  nasi: { h: 0.9073, base: 0.9254, cx: 0.3804, ar: 2.9919, wide: 1.3183 },
  pisang: { h: 0.9073, base: 0.9254, cx: 0.3804, ar: 2.8065, wide: 1.2366 },
  roti: { h: 0.9073, base: 0.9254, cx: 0.3803, ar: 2.8206, wide: 1.243 },
  susu: { h: 0.8927, base: 0.9105, cx: 0.3806, ar: 1.4531, wide: 0.6504 },
  teh: { h: 0.8844, base: 0.9021, cx: 0.38, ar: 1.9551, wide: 0.8842 },
  // Raw ingredients, reached only through rawPhoto below.
  "biji-kopi": { h: 0.8331, base: 0.8939, cx: 0.3426, ar: 1.5757, wide: 1.1273 },
  "bubuk-matcha": { h: 0.8276, base: 0.8966, cx: 0.3421, ar: 1.5831, wide: 1.1458 },
  "teh-hitam": { h: 0.888, base: 0.8944, cx: 0.3279, ar: 1.5808, wide: 1.0883 },
  cup: { h: 0.8854, base: 0.9172, cx: 0.3523, ar: 1.2723, wide: 0.6817 },
  // Stock items: one small size each, they only ever appear as thumbnails.
  "susu-kotak": { h: 0.9202, base: 0.9202, cx: 0.4107, ar: 0.773, wide: 0.43, stock: true },
  gula: { h: 0.92, base: 0.92, cx: 0.4103, ar: 1.8, wide: 1.0033, stock: true },
  telur: { h: 0.9019, base: 0.9019, cx: 0.4103, ar: 2.2075, wide: 1.2552, stock: true },
  tepung: { h: 0.9202, base: 0.9202, cx: 0.4103, ar: 1.3344, wide: 0.7433, stock: true },
  minyak: { h: 0.9202, base: 0.9202, cx: 0.4093, ar: 0.5583, wide: 0.31, stock: true },
  gas: { h: 0.9202, base: 0.9202, cx: 0.4104, ar: 0.9755, wide: 0.5433, stock: true },
  kecap: { h: 0.9202, base: 0.9202, cx: 0.4098, ar: 0.5613, wide: 0.3133, stock: true },
  beras: { h: 0.9058, base: 0.9058, cx: 0.4103, ar: 2.1196, wide: 1.2, stock: true },
  mie: { h: 0.9037, base: 0.9037, cx: 0.4103, ar: 2.1667, wide: 1.2295, stock: true },
  sayur: { h: 0.8829, base: 0.8829, cx: 0.4103, ar: 2.6351, wide: 1.5306, stock: true },
} satisfies Record<string, Photo>;

export type DishPhotoId = keyof typeof PHOTOS;
export type DishGlyph = "beans" | "powder" | "leaf" | "cup" | "mug" | "meal" | "sweet" | "bottle" | "box";

/** [backdrop, floor] */
export type DishHue = readonly [string, string];

const HUES = {
  matcha: ["#C9EDA5", "#68AE48"],
  americano: ["#FFC5CF", "#DF5369"],
  teh: ["#FFD1A0", "#F08935"],
  pisang: ["#FFF09A", "#F0B61B"],
  roti: ["#DEC1F2", "#A26CBD"],
  cappuccino: ["#D7C9BB", "#B18869"],
  susu: ["#FFE2BD", "#E1A063"],
  croissant: ["#FADCA1", "#D99527"],
  arabica: ["#DCC3CA", "#A4506B"],
  nasi: ["#FFBFAC", "#E6654C"],
} satisfies Record<string, DishHue>;

const PHOTO_HUE: Record<DishPhotoId, DishHue> = {
  ...HUES,
  "biji-kopi": HUES.arabica,
  "bubuk-matcha": HUES.matcha,
  "teh-hitam": HUES.teh,
  cup: HUES.susu,
  "susu-kotak": HUES.roti,
  gula: HUES.pisang,
  telur: HUES.matcha,
  tepung: HUES.americano,
  minyak: HUES.nasi,
  gas: HUES.croissant,
  kecap: HUES.teh,
  beras: HUES.matcha,
  mie: HUES.nasi,
  sayur: HUES.susu,
};

export type DishLook = { photo: DishPhotoId | null; glyph: DishGlyph; hue: DishHue };

const COOKED =
  /goreng|bakar|rebus|dadar|ceplok|balado|geprek|kukus|tumis|panggang|sandwich|burger|salad|sup|soto|fried|grilled|toast|roti|nasi|cake|kue|latte|kopi|coffee|teh|tea|shake|smoothie|jus|juice/;
const COLD = /\b(es|iced?|dingin|cold)\b/;
const HOT = /\b(panas|hot)\b/;

/** Stock that is never on a plate or in a glass, whatever else its name says. */
function rawGlyph(n: string): DishGlyph | null {
  if (/\b(biji|beans?)\b/.test(n) && !/kacang|red bean/.test(n)) return "beans";
  if (/\b(bubuk|powder|serbuk)\b/.test(n)) return "powder";
  if (/teh (hitam|hijau|celup|melati)|daun teh|tea (leaves|leaf|bags?)|(black|green) tea/.test(n)) return "leaf";
  if (/\b\d+ ?oz\b|(cup|gelas) (plastik|kertas|paper)|(paper|plastic|cold|hot) cups?\b|\b(sedotan|straws?|tutup|lids?)\b/.test(n))
    return "cup";
  return null;
}

/** The photo of a raw ingredient, only where it shows that very thing: coffee
 *  beans, matcha powder, loose black tea, clear cups. A drink that merely
 *  mentions one of them keeps its drawing. */
function rawPhoto(n: string, raw: DishGlyph): DishPhotoId | null {
  if (raw === "beans") return /kopi|coffee|espresso|arabi[ck]a|robusta/.test(n) && !/hijau|green|mentah/.test(n) ? "biji-kopi" : null;
  if (raw === "powder") return /matcha/.test(n) && !/latte|cokl?at|cokelat|choc/.test(n) ? "bubuk-matcha" : null;
  if (COLD.test(n) || HOT.test(n) || /latte|susu|milk|lemon|leci|lychee|tarik/.test(n)) return null;
  if (raw === "leaf") return /hijau|green|melati|jasmine|celup|\bbags?\b/.test(n) ? null : "teh-hitam";
  return /\b(cups?|gelas)\b/.test(n) && !COOKED.test(n) && !/kertas|paper|sedotan|straw|tutup|\blids?\b/.test(n) ? "cup" : null;
}

function photoFor(n: string): DishPhotoId | null {
  // What the menu sells. Each rule also says what its photo would get wrong.
  if (/matcha/.test(n) && !HOT.test(n) && !/croissant|cake|kue|cookie|roti|pudding|puding|ice cream|es krim|strawberr|stroberi/.test(n))
    return "matcha";
  if (/croissant/.test(n) && !/almond|cokl?at|cokelat|choc|keju|cheese|telur|egg|ham|beef|sandwich|matcha/.test(n)) return "croissant";
  if (/cappuccino|capuccino|cappucino|kapucino/.test(n) && !COLD.test(n)) return "cappuccino";
  if (/americano/.test(n)) return HOT.test(n) ? "arabica" : "americano";
  if (
    /kopi susu|milk coffee/.test(n) ||
    (/latte/.test(n) && COLD.test(n) && !/taro|cokl?at|cokelat|choc|red velvet|teh|tea|chai|strawberr|stroberi/.test(n))
  )
    return HOT.test(n) ? null : "susu";
  if (/arabica|robusta|kopi (hitam|tubruk)|black coffee|long black|manual brew|\bv60\b|filter coffee/.test(n))
    return COLD.test(n) ? "americano" : "arabica";
  if (/teh tarik|teh susu|milk tea/.test(n) && !/boba|bubble|thai|taro/.test(n)) return "teh";
  if (/(pisang|banana)/.test(n) && /goreng|fried|crispy/.test(n) && /keju|cheese/.test(n)) return "pisang";
  if (/roti bakar|toast/.test(n) && /cokl?at|cokelat|choc/.test(n)) return "roti";
  if (/nasi goreng|fried rice/.test(n) && !/seafood|kambing|sapi|udang|ikan|cumi|pete|petai|teri|gila|hijau|vege/.test(n)) return "nasi";

  // What the kitchen buys.
  if (/minyak (sayur|goreng|kelapa)|^minyak$|(cooking|vegetable) oil/.test(n)) return "minyak";
  if (COOKED.test(n)) return null;
  if (/\b(susu|milk|uht)\b/.test(n) && !/cokl?at|cokelat|choc|strawberr|stroberi|jahe|kental|bubuk|soda/.test(n)) return "susu-kotak";
  if (/gula (aren|merah|jawa|kelapa|palem)|(palm|brown) sugar/.test(n) || /^(gula|sugar)$/.test(n)) return "gula";
  if (/\b(telur|telor|eggs?)\b/.test(n)) return "telur";
  if (/tepung|terigu|flour|maizena/.test(n)) return "tepung";
  if (/elpiji|\blpg\b|\bgas\b/.test(n)) return "gas";
  if (/kecap|soy sauce/.test(n)) return "kecap";
  if (/\bberas\b|^rice$/.test(n)) return "beras";
  if (/^(mie?|mi) (instan|telur|kering)|instant noodles?|^(mie?|noodles?)$/.test(n)) return "mie";
  if (/sayur|vegetables?|bawang merah|\bcabai\b|\bcabe\b|\btomat\b/.test(n)) return "sayur";
  return null;
}

function glyphFor(n: string): DishGlyph {
  if (/\bteh\b|\btea\b/.test(n)) return COLD.test(n) ? "cup" : "mug";
  if (/kopi|coffee|latte|espresso|mocha|macchiato|cappuccino|cokl?at panas|hot choc|wedang/.test(n)) return COLD.test(n) ? "cup" : "mug";
  if (/^es |\bes\b|iced|jus|juice|shake|smoothie|soda|squash|lemon|mojito|boba|matcha|susu|milk/.test(n)) return "cup";
  if (/cake|kue|puding|pudding|donat|donut|brownie|cookie|croissant|muffin|roti|toast|pastry|waffle|pancake|ice cream|dessert|tart/.test(n))
    return "sweet";
  if (/nasi|rice|mie|noodle|ayam|chicken|sapi|beef|ikan|fish|udang|soto|bakso|sup|soup|sate|goreng|fried|kentang|fries|burger|sandwich|pasta|spaghetti|salad|telur|egg|pisang|tahu|tempe/.test(n))
    return "meal";
  if (/sirup|syrup|saus|sauce|saos|sambal|cuka|vinegar|\bair\b|water|aqua|galon|sabun|soap|minyak|\boil\b/.test(n)) return "bottle";
  if (/gula|sugar|garam|salt|creamer|krimer|cocoa|kakao/.test(n)) return "powder";
  return "box";
}

const HUE_LIST = [HUES.teh, HUES.matcha, HUES.americano, HUES.pisang, HUES.roti, HUES.nasi, HUES.susu, HUES.croissant];

const cache = new Map<string, DishLook>();

/** Which picture and which two colours an item gets, from its name. */
export function dishLook(name: string): DishLook {
  const known = cache.get(name);
  if (known) return known;
  const n = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const raw = rawGlyph(n);
  const photo = raw ? rawPhoto(n, raw) : photoFor(n);
  const glyph = raw ?? glyphFor(n);
  let hue: DishHue;
  if (photo) hue = PHOTO_HUE[photo];
  else if (/matcha|teh hijau|green tea/.test(n)) hue = HUES.matcha;
  else if (glyph === "beans") hue = HUES.arabica;
  else if (glyph === "leaf") hue = HUES.teh;
  else {
    // The same name always lands on the same colour, on every screen.
    let sum = 0;
    for (let i = 0; i < n.length; i++) sum = (sum * 31 + n.charCodeAt(i)) >>> 0;
    hue = HUE_LIST[sum % HUE_LIST.length];
  }
  const look: DishLook = { photo, glyph, hue };
  if (cache.size > 500) cache.clear();
  cache.set(name, look);
  return look;
}

/** How the object stands in its box, in percent of the box:
 *  floor = where the lower colour starts, stand = where the object touches it,
 *  tall / wide = the most it may take, x = its centre. */
export type DishStage = { floor: number; stand: number; tall: number; wide: number; x: number };

export const DISH_STAGES = {
  /** Small square-ish thumbnail in a list. */
  tile: { floor: 71, stand: 88, tall: 72, wide: 82, x: 50 },
  /** Upright menu card: words on top, food below, room for a button bottom right. */
  card: { floor: 74.3, stand: 93.5, tall: 58.5, wide: 86, x: 45 },
  /** Wide card: words on the left, food on the right. */
  wide: { floor: 68.6, stand: 93, tall: 86, wide: 49, x: 72 },
  /** The big picture on top of a dish page. */
  hero: { floor: 73.5, stand: 93, tall: 75.5, wide: 76, x: 50 },
} satisfies Record<string, DishStage>;

const LIGHT_TOP =
  "linear-gradient(142deg, rgba(255,255,255,.27), rgba(255,255,255,0) 58%), linear-gradient(131deg, rgba(40,37,55,0) 40%, rgba(40,37,55,.07) 48%, rgba(41,18,35,.016))";
const LIGHT_FLOOR = "linear-gradient(100deg, rgba(255,255,255,.2), rgba(255,255,255,0) 60%)";

export function DishPhoto({
  name,
  stage = "tile",
  size = 48,
  dim = false,
  eager = false,
  className = "",
  style,
}: {
  /** The item's name as the owner typed it. */
  name: string;
  stage?: keyof typeof DISH_STAGES | DishStage;
  /** Roughly how tall the box is on screen, in px. Only picks the file size. */
  size?: number;
  /** Sold out: the food fades, the colour stays. */
  dim?: boolean;
  /** Load straight away (a picture at the top of the screen). */
  eager?: boolean;
  className?: string;
  style?: React.CSSProperties;
}) {
  const { photo, glyph, hue } = dishLook(name);
  const s: DishStage = typeof stage === "string" ? DISH_STAGES[stage] : stage;
  const p: Photo | null = photo ? PHOTOS[photo] : null;

  return (
    <span
      aria-hidden
      data-dish={photo ?? `ikon-${glyph}`}
      className={`relative block shrink-0 overflow-hidden ${className}`}
      style={{ background: hue[0], containerType: "size", ...style }}
    >
      <span className="absolute inset-0" style={{ backgroundImage: LIGHT_TOP }} />
      <span
        className="absolute inset-x-0 bottom-0"
        style={{ top: `${s.floor}%`, backgroundColor: hue[1], backgroundImage: LIGHT_FLOOR }}
      />
      {p ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={photo}
          src={p.stock ? `/dishes/${photo}-s.webp` : `/dishes/${photo}-m.webp`}
          srcSet={
            p.stock
              ? undefined
              : [["-s", 160], ["-m", 340], ["", 560]]
                  .map(([tag, h]) => `/dishes/${photo}${tag}.webp ${Math.round(((h as number) / p.h) * p.ar)}w`)
                  .join(", ")
          }
          sizes={p.stock ? undefined : `${Math.round((size * (s.tall / 100) * p.ar) / p.h)}px`}
          alt=""
          draggable={false}
          loading={eager ? "eager" : "lazy"}
          decoding="async"
          className="pointer-events-none absolute max-w-none select-none"
          style={{
            ["--o" as string]: `min(${s.tall}cqh, ${(s.wide / p.wide).toFixed(2)}cqw)`,
            height: `calc(var(--o) / ${p.h})`,
            width: `calc(var(--o) / ${p.h} * ${p.ar})`,
            left: `calc(${s.x}cqw - var(--o) / ${p.h} * ${(p.ar * p.cx).toFixed(4)})`,
            top: `calc(${s.stand}cqh - var(--o) / ${p.h} * ${p.base})`,
            opacity: dim ? 0.5 : 1,
          }}
        />
      ) : (
        <span
          className="absolute"
          style={{
            ["--o" as string]: `min(${s.tall * 0.86}cqh, ${s.wide * 0.8}cqw)`,
            height: "var(--o)",
            width: "var(--o)",
            left: `calc(${s.x}cqw - var(--o) / 2)`,
            top: `calc(${s.stand}cqh - var(--o) * .94)`,
            opacity: dim ? 0.5 : 1,
          }}
        >
          <Glyph kind={glyph} deep={hue[1]} />
        </span>
      )}
    </span>
  );
}

/** Flat drawings for items without a photo: white shapes, details in the
 *  tile's own deep colour, one soft shadow. All stand on y = 45 of 48. */
function Glyph({ kind, deep }: { kind: DishGlyph; deep: string }) {
  const line = {
    fill: "none",
    stroke: `color-mix(in srgb, ${deep} 72%, #1b1210)`,
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
  } as const;
  const tint = `color-mix(in srgb, ${deep} 34%, #fff)`;
  const dark = `color-mix(in srgb, ${deep} 72%, #1b1210)`;
  return (
    <svg viewBox="0 0 48 48" className="block h-full w-full overflow-visible">
      <ellipse cx="27" cy="45" rx="20" ry="2.6" fill="#1b0d08" opacity=".22" />
      {GLYPHS[kind]({ line, tint, dark })}
    </svg>
  );
}

type Pen = { line: React.SVGProps<SVGPathElement>; tint: string; dark: string };

const Bean = ({ x, y, r, line }: { x: number; y: number; r: number; line: string }) => (
  <g transform={`translate(${x} ${y}) rotate(${r})`}>
    <ellipse rx="10.5" ry="7.4" fill="#4a2318" />
    <path d="M-10 .6C-5-3.4-2.6 3.6 1.4 1.2S7-2.6 10.2-.8" fill="none" stroke={line} strokeWidth="1.9" strokeLinecap="round" />
  </g>
);

const GLYPHS: Record<DishGlyph, (pen: Pen) => React.ReactNode> = {
  beans: ({ tint }) => (
    <>
      <Bean x={24.5} y={18} r={-28} line={tint} />
      <Bean x={13.5} y={35} r={18} line={tint} />
      <Bean x={34.5} y={35.6} r={-14} line={tint} />
    </>
  ),
  powder: ({ dark, tint }) => (
    <>
      <path d="M9 27C13 24 16.5 14.5 23 14.5S33 24 39 27Z" fill={dark} />
      <path d="M18.5 22.5c1.6-2.2 2.8-4 5-4.2" fill="none" stroke={tint} strokeWidth="1.8" strokeLinecap="round" />
      <path d="M5 26.5h38c0 8.6-5 14.6-12 16.6V45H17v-1.9C10 41.1 5 35.100 5 26.500Z" fill="#fff" />
      <path d="M8.600 32.500h30.800" fill="none" stroke={tint} strokeWidth="2" />
    </>
  ),
  leaf: ({ dark, tint }) => (
    <>
      <path d="M24 45C8 40 5 27 7.500 14 20 16 26.500 26 24 45Z" fill="#fff" />
      <path d="M24 45c-3-11 3-22 17.500-26C44 32 38 42.500 24 45Z" fill={dark} />
      <path d="M12 20.500C17 27 21 34 23.500 43" fill="none" stroke={tint} strokeWidth="2" strokeLinecap="round" />
      <path d="M36.500 25C31 30 27 36 24.800 43" fill="none" stroke={tint} strokeWidth="2" strokeLinecap="round" />
    </>
  ),
  cup: ({ line, tint }) => (
    <>
      <path d="M26 12 29 2.500h6" {...line} strokeWidth={2.400} />
      <path d="M11 15h26l-2.600 27.300A3 3 0 0 1 31.400 45H16.600a3 3 0 0 1-3-2.700Z" fill="#fff" />
      <path d="M12.300 24h23.400l-1.500 15H13.800Z" fill={tint} />
      <rect x="8.500" y="10.500" width="31" height="5.500" rx="2.200" fill="#fff" />
      <path d="M11 16.800h26" {...line} strokeWidth={1.500} />
    </>
  ),
  mug: ({ line, tint, dark }) => (
    <>
      <path d="M18 12c-2-2.500 2-4.500 0-7.500M26.500 12c-2-2.500 2-4.500 0-7.500" {...line} />
      <path d="M35.500 23.500h3a5.200 5.200 0 0 1 0 10.400h-4" fill="none" stroke="#fff" strokeWidth="3.200" />
      <path d="M7.500 18.500H37V32A13 13 0 0 1 24 45h-3.500a13 13 0 0 1-13-13Z" fill="#fff" />
      <ellipse cx="22.250" cy="18.500" rx="14.750" ry="3.800" fill={tint} />
      <ellipse cx="22.250" cy="18.900" rx="11.800" ry="2.500" fill={dark} />
    </>
  ),
  meal: ({ tint, line }) => (
    <>
      <circle cx="24" cy="10.500" r="2.600" fill="#fff" />
      <path d="M6.500 36C6.500 23 14 13.500 24 13.500S41.500 23 41.500 36Z" fill="#fff" />
      <path d="M13 30.500c.8-5 3.200-8.700 7-10.600" fill="none" stroke={tint} strokeWidth="2.400" strokeLinecap="round" />
      <path d="M3 38.500h42c-1.500 4-4 6.500-8 6.500H11c-4 0-6.500-2.500-8-6.500Z" fill="#fff" />
      <path d="M5 37.200h38" {...line} strokeWidth={1.500} />
    </>
  ),
  sweet: ({ tint, dark }) => (
    <>
      <path d="M5 26 33.500 12C39 14.500 43 19.500 43 26Z" fill="#fff" />
      <circle cx="33" cy="10.500" r="3.600" fill={dark} />
      <path d="M5 26h38v16.500A2.500 2.500 0 0 1 40.500 45h-33A2.500 2.500 0 0 1 5 42.500Z" fill="#fff" />
      <path d="M5 28.500h38v5c-3.200 3-6.300 3-9.500 0-3.200 3-6.300 3-9.500 0-3.200 3-6.300 3-9.500 0-3.200 3-6.300 3-9.500 0Z" fill={tint} />
    </>
  ),
  bottle: ({ tint, dark }) => (
    <>
      <rect x="18.500" y="3" width="11" height="6" rx="1.800" fill={dark} />
      <path d="M19.500 10h9v5.500c0 3 6.500 4.500 6.500 11V42a3 3 0 0 1-3 3H16a3 3 0 0 1-3-3V26.500c0-6.500 6.500-8 6.500-11Z" fill="#fff" />
      <rect x="13" y="27.500" width="22" height="10" fill={tint} />
    </>
  ),
  box: ({ tint, dark }) => (
    <>
      <path d="M24 9 43 16.500 24 24 5 16.500Z" fill="#fff" />
      <path d="M5 16.500 24 24v21L5 37.500Z" fill="#fff" />
      <path d="M43 16.500 24 24v21l19-7.500Z" fill={tint} />
      <path d="M5 16.500 24 24l19-7.500M24 24v21" fill="none" stroke={dark} strokeWidth="1.500" strokeLinejoin="round" />
      <path d="M14.500 12.750 33.500 20.250" fill="none" stroke={dark} strokeWidth="1.500" />
    </>
  ),
};
