"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { api, ApiError, askEarly } from "@/lib/api";
import { setCafeClock } from "@/lib/cafe-clock";
import { formatRupiah } from "@/lib/format";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { DISH_STAGES, DishPhoto, dishLook, type DishPhotoId, type DishStage } from "@/components/DishPhoto";
import { Figure, MoonSpinner, SlideIndicator } from "@/components/motion";
import { IconCheck, IconChevronRight, IconClose, IconPlus, IconSearch } from "@/components/icons";
import { IconMinus, IconTrash } from "./menuIcons";
import { settleRows, settleTaps, useBackCloses, useSettle } from "./layers";
import { MenuCartSheet } from "./MenuCartSheet";
import { MenuItemSheet } from "./MenuItemSheet";
import { OrderMoment, type Landed } from "./OrderMoment";
import { OrderStatusView } from "./OrderStatusView";
import {
  MenuBrand,
  TroublePage,
  freeOutText,
  lineKey,
  linePrice,
  lineSelection,
  tableName,
  type CartLine,
  type Menu,
  type MenuItem,
  type OrderType,
  type Quote,
  type SavedLine,
  type Ticket,
} from "./menuTypes";
import {
  displayName,
  freshSelection,
  isQuickAdd,
  selectedModifiers,
  selectedVariant,
  type Selection,
} from "@/lib/choices";
import { sizeOut } from "@/lib/still-there";
import { groupByCategory, newRef } from "@/lib/pos";
import { takeOut } from "@/components/pos/orderSync";

// The QR menu (M11-T1, svc-8, bill-2): the customer's side of the same system.
// A guest scans the code on the table, chooses, sees the real total, and sends.
// Nothing is charged here. Dine-in: the order joins the table's open bill, the
// cashier confirms it and sends it to the Bar/Dapur, staff bring the nota to the
// table, and the table pays at the counter before leaving; the guest can add
// another round from here. Takeaway: pay at the counter, then it is made. The
// page says only what is known: waiting for the cashier, sent, paid. The order
// is kept by the server; the phone keeps only its id and its private key.

/** The kept bag. `form`: what was filled in next to it. */
type SavedCart = {
  lines: SavedLine[];
  ref: string | null;
  at?: number;
  form?: { orderType: OrderType; table: string; name: string; note: string };
};
type Placed = { id: string; key: string | null; paid?: boolean };

/** Longer ago than this is another visit: a bag nobody sent is not kept for it,
 *  and what was ordered then has nothing to do with what is ordered now. */
const VISIT_MS = 4 * 60 * 60 * 1000;
const longAgo = (at: string | number) => Date.now() - new Date(at).getTime() > VISIT_MS;
/** Paid or cancelled at; an older server only says when it was ordered. */
const endOf = (tk: Ticket) => tk.closed_at ?? tk.placed_at;
/** After a lost answer the phone asks this often whether its order arrived. */
const ASK_MS = 4000;

const lineBody = (bag: CartLine[]) =>
  bag.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((m) => m.id), quantity: l.qty, notes: l.notes || null }));

/** No total by then: the one on screen may no longer be true. */
const QUOTE_SLOW_MS = 700;
const QUOTE_GIVE_UP_MS = 8000;
const QUOTE_RETRY_MS = 4000;

let lineSeq = 0;

/** The dishes the menu opens with, colours side by side as they were drawn. */
const SHOWN_FIRST: DishPhotoId[] = [
  "matcha", "americano", "teh", "pisang", "roti", "nasi", "susu", "cappuccino", "arabica", "croissant",
];

function store<T>(key: string, value: T | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private browsing: the page still works, it just forgets on refresh */
  }
}
function recall<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export default function MenuPage() {
  const { lang, isEn, syncLang, t } = useLang();
  const locale = isEn ? "en-US" : "id-ID";
  const params = useParams<{ token: string }>();
  const token = params.token;
  askEarly(`/menu/${token}`);
  const suffix = token.slice(-16);
  const ORDER_KEY = `wp_menu_order:${suffix}`;
  const CART_KEY = `wp_menu_cart:${suffix}`;
  const NAME_KEY = `wp_menu_name:${suffix}`;

  const [menu, setMenu] = useState<Menu | null>(null);
  const [knownName, setKnownName] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryingLoad, setRetryingLoad] = useState(false);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [search, setSearch] = useState("");
  const [searching, setSearching] = useState(false);
  const [tab, setTab] = useState<string | null>(null); // null = Semua
  const [landed, setLanded] = useState<Landed | null>(null);
  const [picker, setPicker] = useState<{ seq: number; item: MenuItem; editUid: string | null; initial: Selection } | null>(null);
  const pickerSeq = useRef(0);
  const lastPicker = useRef<{ seq: number; item: MenuItem; editUid: string | null; initial: Selection } | null>(null);
  if (picker) lastPicker.current = picker;
  function openPicker(item: MenuItem, editUid: string | null, initial: Selection) {
    setPicker({ seq: ++pickerSeq.current, item, editUid, initial });
  }
  const [checkout, setCheckout] = useState(false);
  const [orderType, setOrderType] = useState<OrderType>("dine_in");
  const [table, setTable] = useState("");
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoteTick, setQuoteTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [placed, setPlaced] = useState<Placed | null>(null);
  // Adding another round to the table's open bill (bill-2): the menu again,
  // but the checkout adds to that bill instead of starting a new order.
  const [adding, setAdding] = useState<{ table: string | null; orderNo: string | null } | null>(null);
  const [scrolled, setScrolled] = useState(false);
  // The cart bar names what was just added for a moment: the guest sees it landed.
  const [justAdded, setJustAdded] = useState<{ n: number; text: string } | null>(null);
  useEffect(() => {
    if (!justAdded) return;
    const h = setTimeout(() => setJustAdded(null), 2400);
    return () => clearTimeout(h);
  }, [justAdded]);
  // Set from the first try until the café answers it: also while the bag changes.
  const submitRef = useRef<string | null>(null);
  /** Such a try is waiting for its answer, and nobody is sending. */
  const [unanswered, setUnanswered] = useState(false);
  const [changedLate, setChangedLate] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const tabRowRef = useRef<HTMLDivElement>(null);

  const loadMenu = useCallback(async (manual = false) => {
    if (manual) setRetryingLoad(true);
    try {
      const m = await api<Menu>(`/menu/${token}`);
      syncLang(m.language_preference);
      setCafeClock(m);
      const en = normalizeLang(m.language_preference) === "en";
      document.title = en ? `${m.business_name} Menu` : `Menu ${m.business_name}`;
      setMenu(m);
      store(NAME_KEY, m.business_name);
      setLoadError(null);
      return m;
    } catch (e: unknown) {
      setLoadError(
        e instanceof ApiError
          ? e.detail
          : getActiveLang() === "en"
            ? "Could not load menu — check your signal and try again."
            : "Menu belum bisa dimuat — periksa sinyal, lalu coba lagi."
      );
      return null;
    } finally {
      if (manual) setRetryingLoad(false);
    }
  }, [token, syncLang, NAME_KEY]);
  // A phone lies on the table for hours: prices and promos are looked at again
  // when the guest picks it up, and now and then while it is being read.
  useEffect(() => {
    const look = () => document.visibilityState === "visible" && void loadMenu();
    document.addEventListener("visibilitychange", look);
    const h = window.setInterval(look, 5 * 60_000);
    return () => {
      document.removeEventListener("visibilitychange", look);
      window.clearInterval(h);
    };
  }, [loadMenu]);
  useEffect(() => {
    void loadMenu();
    setKnownName(recall<string>(NAME_KEY));
    setPlaced(recall<Placed>(ORDER_KEY));
  }, [loadMenu, ORDER_KEY, NAME_KEY]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 60);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  /** Rebuild a cart from ids against the menu as it is now: anything gone or
   *  sold out is dropped, and the guest is told which. */
  const rebuild = useCallback((saved: SavedLine[], m: Menu) => {
    const byId = new Map(m.items.map((i) => [i.id, i]));
    const kept: CartLine[] = [];
    const dropped: string[] = [];
    for (const s of saved) {
      const item = byId.get(s.item_id);
      const variant = item && s.variant_id ? item.variants.find((v) => v.id === s.variant_id) ?? null : item ? selectedVariant(item, freshSelection(item)) : null;
      const mods = item ? item.modifier_groups.flatMap((g) => g.modifiers).filter((x) => s.modifier_ids.includes(x.id)) : [];
      const sizeGone = item?.available && variant ? sizeOut(variant) : false;
      if (!item || !item.available || sizeGone || (s.variant_id && !variant) || mods.length !== s.modifier_ids.length) {
        dropped.push(item ? (sizeGone ? displayName(item, variant) : item.name) : t("Satu menu", "An item"));
        continue;
      }
      kept.push({ uid: `m${++lineSeq}`, item, variant, modifiers: mods, qty: s.qty, notes: s.notes });
    }
    return { kept, dropped };
  }, [t]);

  // A refresh before sending keeps the guest's choices.
  const restored = useRef(false);
  useEffect(() => {
    if (!menu || restored.current) return;
    restored.current = true;
    const saved = recall<SavedCart>(CART_KEY);
    if (!saved) return;
    if (saved.at && longAgo(saved.at)) return store(CART_KEY, null);
    if (saved.form) {
      setOrderType(saved.form.orderType);
      setTable(saved.form.table);
      setName(saved.form.name);
      setNote(saved.form.note);
    }
    const { kept, dropped } = rebuild(saved.lines, menu);
    setCart(kept);
    submitRef.current = saved.ref;
    setUnanswered(saved.ref !== null);
    if (dropped.length)
      setNotice(
        t(
          `${dropped.join(", ")} sedang tidak tersedia dan dihapus dari pesananmu.`,
          `${dropped.join(", ")} is currently unavailable and was removed from your order.`
        )
      );
  }, [menu, CART_KEY, rebuild, t]);
  const keepCart = useCallback((bag: CartLine[] = cart) => {
    const saved: SavedCart = {
      at: Date.now(),
      lines: bag.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((m) => m.id), qty: l.qty, notes: l.notes })),
      ref: submitRef.current,
      form: { orderType, table, name, note },
    };
    store(CART_KEY, bag.length || saved.ref ? saved : null);
  }, [cart, orderType, table, name, note, CART_KEY]);
  useEffect(() => {
    if (restored.current) keepCart();
  }, [keepCart]);

  function putLine(item: MenuItem, sel: Selection, replaceUid: string | null) {
    setCart((prev) => {
      const base = replaceUid ? prev.filter((l) => l.uid !== replaceUid) : prev;
      const draft: CartLine = {
        uid: replaceUid ?? `m${++lineSeq}`,
        item,
        variant: selectedVariant(item, sel),
        modifiers: selectedModifiers(item, sel),
        qty: sel.qty,
        notes: sel.notes.trim(),
      };
      const found = base.find((l) => lineKey(l) === lineKey(draft));
      if (found) return base.map((l) => (l === found ? { ...l, qty: Math.min(99, l.qty + draft.qty) } : l));
      const at = replaceUid ? prev.findIndex((l) => l.uid === replaceUid) : -1;
      return at >= 0 ? [...base.slice(0, at), draft, ...base.slice(at)] : [...base, draft];
    });
    if (!replaceUid) setJustAdded({ n: Date.now(), text: `+${sel.qty} ${displayName(item, selectedVariant(item, sel))}` });
  }

  function changeQty(uid: string, delta: number) {
    // A row that goes brings the next one under the finger.
    if (cart.some((l) => l.uid === uid && l.qty + delta <= 0)) settleTaps();
    setCart((prev) => prev.map((l) => (l.uid === uid ? { ...l, qty: Math.min(99, l.qty + delta) } : l)).filter((l) => l.qty > 0));
  }

  /** The bag with the dishes as this menu has them. Says which prices moved. */
  const refreshCart = useCallback((lines: CartLine[], m: Menu) => {
    const { kept, dropped } = rebuild(
      lines.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((x) => x.id), qty: l.qty, notes: l.notes })),
      m
    );
    const moved = kept.flatMap((l) => {
      const old = lines.find((x) => lineKey(x) === lineKey(l));
      return old && linePrice(old) !== linePrice(l) ? [`${displayName(l.item, l.variant)} ${formatRupiah(linePrice(old))} → ${formatRupiah(linePrice(l))}`] : [];
    });
    return { kept, dropped, moved };
  }, [rebuild]);
  const movedKey = useRef("");

  const body = useMemo(() => lineBody(cart), [cart]);

  // The bill these dishes go on: this phone's own, or the one of its table. The
  // price is asked together with it, so what is shown is what that bill rises by.
  const where = useMemo(
    () =>
      adding && placed?.key
        ? { order_id: placed.id, key: placed.key }
        : !adding && orderType === "dine_in" && table.trim()
          ? { table_label: table.trim() }
          : {},
    [adding, placed, orderType, table]
  );

  // The real total, from the server, before sending.
  useEffect(() => {
    if (!checkout || cart.length === 0) {
      setQuote(null);
      setQuoteError(null);
      return;
    }
    let cancelled = false;
    const timers: number[] = [];
    const later = (ms: number, run: () => void) => timers.push(window.setTimeout(run, ms));
    const ask = () => {
      let answered = false;
      later(QUOTE_SLOW_MS, () => !answered && setQuote(null));
      // Out of reach, or a line that hangs: asked again until the total is there.
      const again = () => {
        answered = true;
        setQuote(null);
        setQuoteError(t("Total belum bisa dihitung — periksa sinyal.", "Could not calculate total — check your signal."));
        later(QUOTE_RETRY_MS, ask);
      };
      later(QUOTE_GIVE_UP_MS, () => !answered && again());
      api<Quote>(`/menu/${token}/quote`, { body: { lines: body, order_type: adding ? "dine_in" : orderType, ...where } })
        .then((q) => {
          if (cancelled || answered) return;
          answered = true;
          setQuote(q);
          setQuoteError(null);
          // The owner changed a price while this page was open: the rows follow
          // the total, and the guest is told.
          const now = cart.map((l, i) => Number(q.lines?.[i]?.unit_price ?? linePrice(l)));
          const key = JSON.stringify(now);
          if (now.every((p, i) => p === linePrice(cart[i])) || movedKey.current === key) return;
          movedKey.current = key;
          void loadMenu().then((m) => {
            if (cancelled || !m) return;
            const { kept, moved } = refreshCart(cart, m);
            setCart(kept);
            if (moved.length) setNotice(t(`Harga berubah: ${moved.join(", ")}.`, `Price changed: ${moved.join(", ")}.`));
          });
        })
        .catch(async (e: unknown) => {
          if (cancelled || answered) return;
          if (!(e instanceof ApiError) || !e.decided) return again();
          answered = true;
          setQuote(null);
          setQuoteError(e.detail);
          if (e.status === 409 || e.status === 404) {
            const m = await loadMenu();
            if (m) {
              const { kept, dropped } = rebuild(
                cart.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((x) => x.id), qty: l.qty, notes: l.notes })),
                m
              );
              if (dropped.length) {
                settleRows();
                setCart(kept);
                setQuoteError(null); // the notice says it, with the name of the dish
                setNotice(
                  t(
                    `${dropped.join(", ")} baru saja habis dan dihapus dari pesananmu.`,
                    `${dropped.join(", ")} just sold out and was removed from your order.`
                  )
                );
              }
            }
          }
        });
    };
    later(200, ask);
    return () => {
      cancelled = true;
      timers.forEach(clearTimeout);
    };
  }, [checkout, body, orderType, token, loadMenu, rebuild, refreshCart, cart, adding, where, t, quoteTick]);

  // What promos take off the bag, for the bar at the foot of the menu. Only the
  // server knows it, and it is asked only when a dish in the bag has a promo.
  const [bagOff, setBagOff] = useState(0);
  const promoInBag = cart.some((l) => l.item.promos?.length);
  useEffect(() => {
    if (!promoInBag) return setBagOff(0);
    if (checkout) return;
    let off = false;
    const h = window.setTimeout(() => {
      api<Quote>(`/menu/${token}/quote`, { body: { lines: body, order_type: adding ? "dine_in" : orderType, ...where } })
        .then((q) => !off && setBagOff(Number(q.promo_total ?? 0) - (q.bonus ?? []).reduce((n, b) => n + Number(b.unit_price) * Number(b.quantity), 0)))
        .catch(() => undefined); // the bag itself says so when it cannot be priced
    }, 200);
    return () => {
      off = true;
      window.clearTimeout(h);
    };
  }, [promoInBag, checkout, body, orderType, adding, where, token]);
  /** What promos take off one choice on the dish page: never more than its own price, the rest is another dish's. */
  const promoOff = useCallback(
    (item: MenuItem, sel: Selection) =>
      api<Quote>(`/menu/${token}/quote`, {
        body: {
          lines: [{ item_id: item.id, variant_id: selectedVariant(item, sel)?.id ?? null, modifier_ids: selectedModifiers(item, sel).map((m) => m.id), quantity: sel.qty, notes: null }],
          order_type: adding ? "dine_in" : orderType,
          ...where,
        },
      }).then((q) => Math.min(Number(q.lines?.[0]?.unit_price ?? Infinity) * sel.qty, Number(q.promo_total ?? 0) - (q.bonus ?? []).reduce((n, b) => n + Number(b.unit_price) * Number(b.quantity), 0))),
    [token, orderType, adding, where]
  );

  /** A repeated send is answered with what the first one brought: this phone's
   *  newest round on the order. `rest` is in the bag but not on the order,
   *  `extra` says that the order holds something the bag no longer does. */
  function compareSent(tk: Ticket, bag: CartLine[]) {
    const mine = tk.lines.filter((l) => l.mine);
    const round = Math.max(1, ...mine.map((l) => l.round ?? 1));
    const key = (item: string, variant: string | null | undefined, mods: string[] | undefined, notes: string | null) =>
      JSON.stringify([item, variant ?? null, [...(mods ?? [])].sort(), (notes ?? "").trim()]);
    // A dish with one size goes by its name alone.
    const oneSize = new Set(bag.filter((l) => l.item.variants.length <= 1).map((l) => l.item.id));
    const there = mine
      .filter((l) => (l.round ?? 1) === round)
      .map((l) => ({ key: key(l.item_id, oneSize.has(l.item_id) ? null : l.variant_id, l.modifier_ids, l.notes), qty: Number(l.quantity) }));
    const rest = takeOut(bag, (l) => key(l.item.id, oneSize.has(l.item.id) ? null : l.variant?.id, l.modifiers.map((m) => m.id), l.notes), there, () => `m${++lineSeq}`);
    const pieces = (rows: { qty: number }[]) => rows.reduce((n, l) => n + l.qty, 0);
    return { rest, extra: pieces(there) > pieces(bag) - pieces(rest) };
  }

  async function send() {
    if (cart.length === 0 || busy || !quote) return;
    if (!adding && orderType === "dine_in" && !table.trim()) {
      setSubmitError(t("Isi nomor meja dulu ya.", "Please enter your table number first."));
      return;
    }
    setBusy(true);
    setSubmitError(null);
    setNotice(null); // read, and sent all the same
    // One reference per submission, kept across retries and refreshes: if the
    // first try reached the café before the signal dropped, the retry returns
    // that same order instead of a second one. A cart changed in between keeps
    // it too: what the first try did not bring goes along right after it.
    const again = submitRef.current !== null;
    if (!submitRef.current) submitRef.current = newRef();
    setUnanswered(false);
    keepCart();
    let onto = adding && placed?.key ? placed : null;
    const post = (bag: CartLine[], shown: Quote, said = note.trim() || null) => {
      const agreed = {
        lines: lineBody(bag),
        note: said,
        client_ref: submitRef.current,
        expected_total: shown.total,
        // The free items on this screen: one that sold out meanwhile is said before the order goes.
        expected_free: (shown.bonus ?? []).map((b) => ({ item_id: b.item_id, quantity: b.quantity })),
        whole_bill: true,
      };
      return onto
        ? api<Ticket>(`/menu/${token}/orders/${onto.id}/lines`, { body: { ...agreed, key: onto.key } })
        : api<Ticket>(`/menu/${token}/orders`, {
            body: {
              ...agreed,
              order_type: orderType,
              table_label: orderType === "dine_in" ? table.trim() : null,
              guest_name: name.trim() || null,
            },
          });
    };
    // The first try did arrive, and this is what is still to be sent.
    let left: CartLine[] | null = null;
    try {
      let tk = await post(cart, quote);
      let late = false;
      if (again) {
        const over = tk.status !== "open";
        const { rest, extra } = compareSent(tk, cart);
        if (over && tk.stage === "cancelled" && !longAgo(endOf(tk))) {
          submitRef.current = null;
          keepCart();
          setAdding(null);
          store(ORDER_KEY, null);
          setPlaced(null);
          setSubmitError(cancelledText);
          return;
        }
        late = extra;
        // Another visit: what is in the bag now is all meant for today.
        const today = over && longAgo(endOf(tk)) ? cart : rest;
        if (today.length) {
          left = today;
          if (over) onto = null;
          else if (!onto) onto = { id: tk.id, key: tk.access_key };
          submitRef.current = newRef();
          store(ORDER_KEY, onto);
          keepCart(today);
          late = false;
          const shown = today === cart ? quote : await api<Quote>(`/menu/${token}/quote`, { body: { lines: lineBody(today), order_type: tk.order_type, ...(onto ? { order_id: onto.id, key: onto.key } : where) } });
          tk = await post(today, shown, today === cart ? undefined : null);   // the note went with the first try
        }
      }
      const saved = onto ?? { id: tk.id, key: tk.access_key };
      setAdding(null);
      store(ORDER_KEY, saved);
      submitRef.current = null;
      setChangedLate(late);
      emptyBag();
      setLanded({
        number: tk.order_no ?? tk.code,
        place:
          tk.order_type === "takeaway"
            ? t("Bawa pulang", "Takeaway")
            : tk.table_label
              ? tableName(tk.table_label, isEn)
              : "",
      });
      setPlaced(saved);
      setTab(null);
      window.scrollTo(0, 0);
    } catch (e: unknown) {
      if (left) {
        // Only these are still to be sent, and the page shows it that way.
        setCart(left);
        setPlaced(onto);
        setAdding(onto ? { table: table.trim() || null, orderNo: null } : null);
      }
      if (e instanceof ApiError) {
        setSubmitError(e.detail);
        if (e.status === 409 && onto && /dibayar|dibatalkan|paid|cancelled/i.test(e.detail)) {
          // The table paid (or the bill was cancelled) meanwhile: this round
          // becomes a new order. The cart stays; the guest sends it again.
          setAdding(null);
          store(ORDER_KEY, null);
          setPlaced(null);
          submitRef.current = null;
        } else if (e.status === 409) {
          // A price, a dish or the bill itself moved: re-quote with the cart intact.
          submitRef.current = null;
          setQuote(null);
          const m = await loadMenu();
          if (m) {
            const { kept, dropped, moved } = refreshCart(left ?? cart, m);
            setCart(kept);
            if (dropped.length) settleRows();
            if (dropped.length || moved.length) setSubmitError(null); // the notice says it, with the name of the dish
            if (dropped.length)
              setNotice(
                t(
                  `${dropped.join(", ")} sedang tidak tersedia dan dihapus dari pesananmu.`,
                  `${dropped.join(", ")} is currently unavailable and was removed from your order.`
                )
              );
            else if (moved.length) setNotice(t(`Harga berubah: ${moved.join(", ")}.`, `Price changed: ${moved.join(", ")}.`));
          } else setQuoteTick((n) => n + 1);
        }
      } else {
        setSubmitError(
          onto
            ? t(
                'Sinyal terputus. Tekan "Tambahkan ke pesanan" lagi — pesananmu tidak akan terkirim dua kali.',
                'Signal lost. Tap "Add to order" again — your order will not be submitted twice.'
              )
            : t(
                'Sinyal terputus. Tekan "Kirim pesanan" lagi — pesananmu tidak akan terkirim dua kali.',
                'Signal lost. Tap "Submit order" again — your order will not be submitted twice.'
              )
        );
      }
    } finally {
      setBusy(false);
      setUnanswered(submitRef.current !== null);
    }
  }

  const cancelledText = t(
    "Pesanan yang tadi sudah masuk, lalu dibatalkan di kasir. Kalau masih mau, kirim lagi: jadi pesanan baru.",
    "Your earlier order went through and was then cancelled at the counter. If you still want it, send it again as a new order."
  );
  function emptyBag() {
    setNotice(null);
    store(CART_KEY, null);
    setCart([]);
    setOrderType("dine_in");
    setTable("");
    setName("");
    setNote("");
    setCheckout(false);
  }

  /** The answer to the last try was lost. As soon as the phone has a signal it
   *  asks what became of it, so the bag of an order that did arrive is not sent
   *  a second time, today or on another visit. */
  async function askArrived() {
    const ref = submitRef.current;
    if (!ref || busy) return;
    const tk = await api<Ticket | null>(`/menu/${token}/sent/${ref}`).catch(() => null);   // also an older server
    const now = live.current;
    if (!tk || submitRef.current !== ref || now.busy) return;
    const over = tk.status !== "open";
    const { rest, extra } = compareSent(tk, now.cart);
    // Not under the finger of someone who is about to send the rest: that tap settles it.
    if (now.checkout && !over && rest.length) return;
    submitRef.current = null;
    setUnanswered(false);
    setSubmitError(null);
    if (over && longAgo(endOf(tk))) return emptyBag();
    if (over && tk.stage === "cancelled") {
      setAdding(null);
      store(ORDER_KEY, null);
      setPlaced(null);
      keepCart(now.cart);
      return setNotice(cancelledText);
    }
    const saved = { id: tk.id, key: tk.access_key };
    setChangedLate(extra && !rest.length);
    if (!rest.length) emptyBag();
    else {
      setCart(rest);
      keepCart(rest);
      const names = rest.map((l) => `${l.qty}× ${displayName(l.item, l.variant)}`).join(", ");
      setNotice(
        t(
          `Pesanan yang tadi sudah masuk${over ? " dan sudah dibayar" : ""}. Belum ikut: ${names}. Kirim kalau masih mau.`,
          `Your earlier order went through${over ? " and is paid" : ""}. Not included yet: ${names}. Send it if you still want it.`
        )
      );
    }
    // Paid, with something left in the bag: that is an order of its own.
    const show = over && rest.length ? null : saved;
    store(ORDER_KEY, show);
    setPlaced(show);
    setAdding(show && rest.length ? { table: tk.table_label, orderNo: tk.order_no ?? null } : null);
  }
  const live = useRef({ cart, busy, checkout });
  live.current = { cart, busy, checkout };
  const askNow = useRef(askArrived);
  askNow.current = askArrived;
  useEffect(() => {
    if (!unanswered) return;
    void askNow.current();
    const id = window.setInterval(() => void askNow.current(), ASK_MS);
    return () => window.clearInterval(id);
  }, [unanswered]);

  function orderAgain() {
    store(ORDER_KEY, null);
    setPlaced(null);
    setAdding(null);
    window.scrollTo(0, 0);
  }

  const q = search.trim().toLocaleLowerCase(locale);
  const items = useMemo(
    () => (menu?.items ?? []).filter((i) => !q || i.name.toLocaleLowerCase(locale).includes(q)),
    [menu, q, locale]
  );
  const categories = useMemo(() => groupByCategory(menu?.items ?? [], lang), [menu, lang]);
  const activeTab = categories.some((c) => c.name === tab) ? tab : null;
  // "Semua" opens with the dishes that have a picture, in the order the menu was
  // drawn; the rest follow by category. Available first, sold out stays visible below.
  const shown = useMemo(() => {
    const list = activeTab
      ? categories.find((c) => c.name === activeTab)?.items ?? []
      : categories.flatMap((c) => c.items);
    const rank = (i: MenuItem) => {
      const photo = dishLook(i.name).photo;
      const at = photo ? SHOWN_FIRST.indexOf(photo) : -1;
      return at === -1 ? SHOWN_FIRST.length : at;
    };
    return [...list].sort(
      (a, b) => Number(b.available) - Number(a.available) || rank(a) - rank(b)
    );
  }, [categories, activeTab]);

  useEffect(() => {
    const row = tabRowRef.current;
    const chip = row?.querySelector<HTMLElement>('[data-slide-active="true"]');
    if (!row || !chip) return;
    const maxScroll = Math.max(0, row.scrollWidth - row.clientWidth);
    if (maxScroll <= 1) return;
    const target = Math.min(maxScroll, Math.max(0, chip.offsetLeft - row.clientWidth / 2 + chip.offsetWidth / 2));
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollTo({ left: target, behavior: calm ? "auto" : "smooth" });
  }, [activeTab, searching]);

  function goTab(name: string | null) {
    setTab(name);
    // A new list starts at its top, under the tabs that stay put.
    if (window.scrollY > 56) window.scrollTo(0, 56);
  }
  function closeSearch() {
    setSearch("");
    setSearching(false);
    searchRef.current?.blur();
  }

  // Which page this is. Under "Tambah pesanan" lies the order it adds to, and
  // the back button returns there; under the search, the menu.
  const page = placed && !adding ? "status" : adding ? "adding" : "menu";
  useSettle(page);
  useBackCloses(page === "adding", () => setAdding(null));
  useBackCloses(searching && page !== "status", closeSearch);
  const seenPaid = useCallback(() => {
    if (!placed) return;
    const now = { ...placed, paid: true };
    store(ORDER_KEY, now);
    setPlaced(now);
  }, [placed, ORDER_KEY]);

  // Whose page this is, also while the menu is loading or out of reach.
  const brand = menu?.business_name ?? knownName ?? (loadError ? "Poernama" : null);
  const moment = landed && <OrderMoment landed={landed} brand={brand} onDone={() => setLanded(null)} />;

  if (placed && !adding) {
    return (
      <>
        <OrderStatusView
          token={token}
          placed={placed}
          brand={brand}
          onAgain={orderAgain}
          onPaid={seenPaid}
          staleMs={VISIT_MS}
          note={
            changedLate
              ? t(
                  "Pesanan ini sudah masuk sebelum kamu ubah. Kalau ada yang tidak jadi, bilang ke kasir.",
                  "This order went through before you changed it. If something should come off, tell the cashier."
                )
              : null
          }
          onAdd={(tableLabel, orderNo) => {
            setSubmitError(null);
            setAdding({ table: tableLabel, orderNo: orderNo ?? null });
            window.scrollTo(0, 0);
          }}
        />
        {moment}
      </>
    );
  }

  if (loadError && !menu) {
    return (
      <TroublePage
        brand={brand ?? "Poernama"}
        title={t("Menu belum bisa dibuka", "Menu unavailable")}
        text={loadError}
      >
        <button
          type="button"
          disabled={retryingLoad}
          onClick={() => void loadMenu(true)}
          className="gm-cta gm-press mt-6"
        >
          {retryingLoad ? (
            <>
              <MoonSpinner className="h-4 w-4" />
              <span>{t("Memuat…", "Loading…")}</span>
            </>
          ) : (
            <span>{t("Coba lagi", "Try again")}</span>
          )}
        </button>
      </TroublePage>
    );
  }

  const count = cart.reduce((n, l) => n + l.qty, 0);
  const estimate = Math.max(0, cart.reduce((s, l) => s + linePrice(l) * l.qty, 0) - bagOff);

  /** What the bag already holds of one dish, in a few words. */
  function bagSummary(lines: CartLine[]): string | null {
    const parts = lines
      .map((l) => {
        const words = [
          ...(l.variant && l.item.variants.length > 1 ? [l.variant.name] : []),
          ...l.modifiers.map((m) => m.name),
          ...(l.notes ? [l.notes] : []),
        ];
        return words.length ? `${l.qty}× ${words.join(", ")}` : "";
      })
      .filter(Boolean);
    if (parts.length === 0) return null;
    return parts.length === 1 ? parts[0] : `${parts[0]} · +${parts.length - 1} ${t("lagi", "more")}`;
  }

  /** Everything a card or a search row needs to know about its dish. */
  function facts(item: MenuItem) {
    const lines = cart.filter((l) => l.item.id === item.id);
    const sized = item.variants.length > 1;
    const quick = isQuickAdd(item);
    const price = sized ? Math.min(...item.variants.map((v) => Number(v.sell_price))) : Number(item.sell_price);
    const only = quick && item.available && lines.length === 1 ? lines[0] : null;
    const promo = item.promos?.length ? item.promos.join(", ") : null;
    const freeOut = item.available && item.free_out?.length ? freeOutText(item.free_out, isEn) : null;
    // The server's promo price is for `sell_price`; another size is priced on the dish page.
    const promoPrice = item.promo_price != null && price === Number(item.sell_price) ? Number(item.promo_price) : null;
    const from = sized ? `${t("dari", "from")} ` : "";
    return {
      sized,
      quick,
      only,
      inBag: lines.reduce((n, l) => n + l.qty, 0),
      summary: item.available ? bagSummary(lines) : null,
      promo,
      freeOut,
      priceText: `${from}${formatRupiah(promoPrice ?? price)}`,
      /** Without its Rp: it stands right behind the price that counts. */
      was: promoPrice === null ? null : formatRupiah(price).replace(/^Rp\s*/, ""),
      choose: quick ? null : sized ? t("Pilih ukuran", "Choose size") : t("Pilih varian", "Options"),
      open: () =>
        only ? openPicker(item, only.uid, lineSelection(only)) : openPicker(item, null, freshSelection(item)),
    };
  }

  function dishCard(item: MenuItem, wide: boolean) {
    const f = facts(item);
    const words = item.name.split(/\s+/);
    const short = words.length <= 2 && words.every((w) => w.length <= 8);
    // Long names take a second line; the food makes room for them.
    let rows = 1;
    let used = 0;
    for (const w of words) {
      if (used && used + 1 + w.length > 14) {
        rows++;
        used = w.length;
      } else used += (used ? 1 : 0) + w.length;
    }
    const textFoot = 10 + Math.min(rows, 2) * 20.5 + 22 + (f.choose || f.summary ? 18 : 0) + (f.promo ? 18 : 0) + (f.freeOut ? 36 : 0) + 5;
    const small: DishStage = { ...DISH_STAGES.card, tall: Math.min(58.5, ((200 - textFoot) / 214) * 100) };
    return (
      <li key={item.id} className={wide ? "col-span-2" : ""}>
        <div className="gm-card" data-wide={wide} data-short={short} data-long={item.name.length > 24} data-out={!item.available}>
          <button
            type="button"
            className="gm-card-hit"
            disabled={!item.available}
            onClick={f.open}
            aria-label={[
              item.name,
              f.priceText,
              f.promo && `Promo ${f.promo}`,
              f.freeOut,
              item.available ? (f.summary ?? f.choose) : t("Habis", "Sold out"),
            ]
              .filter(Boolean)
              .join(", ")}
          >
            <DishPhoto
              name={item.name}
              stage={wide ? "wide" : small}
              size={wide ? 204 : 214}
              dim={!item.available}
              className="!absolute inset-0 h-full w-full"
            />
            <span className="gm-card-text">
              <b>{item.name}</b>
              <i>
                {f.priceText}
                {f.was && <s>{f.was}</s>}
              </i>
              {f.promo && (
                <small data-promo>
                  <span className="truncate">{f.promo}</span>
                </small>
              )}
              {f.freeOut && (
                <small data-out>
                  <span className="line-clamp-2">{f.freeOut}</span>
                </small>
              )}
              {f.summary ? (
                <small>
                  <IconCheck className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{f.summary}</span>
                </small>
              ) : (
                f.choose && !wide && <small>{f.choose}</small>
              )}
            </span>
            {wide && f.choose && item.available && (
              <span className="gm-card-pill">
                {f.choose}
                <IconChevronRight className="h-[18px] w-[18px]" />
              </span>
            )}
            {f.choose && item.available && (!wide || f.inBag > 0) && (
              <span className="gm-dot">
                {f.inBag > 0 ? (
                  <span key={f.inBag} data-on="true">
                    {f.inBag}
                  </span>
                ) : (
                  <span>
                    <IconChevronRight className="h-[22px] w-[22px]" />
                  </span>
                )}
              </span>
            )}
          </button>
          {!item.available ? (
            <span className="gm-out">{t("Habis", "Sold out")}</span>
          ) : f.only ? (
            <div className="gm-step" role="group" aria-label={t(`Jumlah ${item.name}`, `${item.name} quantity`)}>
              <button
                type="button"
                onClick={() => f.only && changeQty(f.only.uid, -1)}
                aria-label={
                  f.only.qty === 1
                    ? t(`Kurangi ${item.name} (hapus)`, `Decrease ${item.name} (remove)`)
                    : t(`Kurangi ${item.name}`, `Decrease ${item.name}`)
                }
                className="gm-press"
              >
                {f.only.qty === 1 ? <IconTrash className="h-5 w-5" /> : <IconMinus className="h-5 w-5" />}
              </button>
              <span>
                <span key={f.only.qty} className="gm-tick">
                  {f.only.qty}
                </span>
              </span>
              <button
                type="button"
                onClick={() => f.only && changeQty(f.only.uid, 1)}
                disabled={f.only.qty >= 99}
                aria-label={t(`Tambah ${item.name}`, `Increase ${item.name}`)}
                className="gm-press"
              >
                <IconPlus className="h-5 w-5" />
              </button>
            </div>
          ) : f.quick ? (
            <button
              type="button"
              className="gm-dot gm-press"
              onClick={() => putLine(item, freshSelection(item), null)}
              aria-label={t(`Tambah ${item.name}`, `Add ${item.name}`)}
            >
              {f.inBag > 0 ? (
                <span key={f.inBag} data-on="true">
                  {f.inBag}
                </span>
              ) : (
                <span>
                  <IconPlus className="h-[22px] w-[22px]" />
                </span>
              )}
            </button>
          ) : null}
        </div>
      </li>
    );
  }

  /** One dish, one wide card; two are both wide; four sit two by two; a longer
   *  list opens with a wide one and repeats that every fifth dish. A card left
   *  alone on its row takes the whole of it. */
  function isWide(i: number, n: number): boolean {
    if (n <= 2) return true;
    if (n === 4) return false;
    if (i % 5 === 0) return true;
    return i === n - 1 && (i % 5) % 2 === 1;
  }

  return (
    <main className="mx-auto min-h-[100dvh] max-w-[480px] px-4 pb-28">
      <div className="gm-top" data-scrolled={scrolled} data-adding={adding !== null}>
        <header className="flex h-[44px] justify-center pt-1">
          <h1 className="min-w-0" aria-label={menu?.business_name ?? undefined}>
            {menu ? <MenuBrand name={menu.business_name} /> : <span className="gm-bone block h-7 w-36 !rounded-full" />}
          </h1>
        </header>
        {/* Its own row under the sign, and it stays when the sign scrolls away:
            the way back to the order is always there. */}
        {adding && (
          <button type="button" onClick={() => setAdding(null)} className="gm-press flex min-h-[44px] w-full items-center justify-between gap-3 text-left text-[14px] leading-[18px]">
            <span className="min-w-0 font-medium text-[#555860] [overflow-wrap:anywhere]">
              {t("Tambah pesanan", "Add-on round")}
              {adding.table
                ? ` · ${tableName(adding.table, isEn)}`
                : adding.orderNo
                  ? ` · #${adding.orderNo}`
                  : ""}
            </span>
            <span className="flex shrink-0 items-center gap-0.5 font-bold text-[color:var(--accent)]">
              {t("Lihat pesananku", "View my order")}
              <IconChevronRight className="-mr-1 h-4 w-4" />
            </span>
          </button>
        )}
        <div className={`relative ${adding ? "mt-0.5" : "mt-2"}`}>
          <label className="block">
            <span className="sr-only">{t("Cari menu", "Search menu")}</span>
            <IconSearch className="pointer-events-none absolute left-[13px] top-1/2 h-[21px] w-[21px] -translate-y-1/2 text-[#555860]" />
            <input
              ref={searchRef}
              type="search"
              enterKeyHint="search"
              autoComplete="off"
              value={search}
              onFocus={() => setSearching(true)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") closeSearch();
              }}
              onChange={(e) => {
                setSearch(e.target.value);
                setSearching(true);
              }}
              className="gm-search"
              placeholder={t("Cari menu", "Search menu")}
            />
          </label>
          {searching && (
            <button
              type="button"
              onClick={() => {
                if (!search) return closeSearch();
                setSearch("");
                searchRef.current?.focus();
              }}
              aria-label={search ? t("Hapus pencarian", "Clear search") : t("Tutup pencarian", "Close search")}
              className="absolute right-0 top-0 flex h-11 w-11 items-center justify-center rounded-full text-[color:var(--accent)]"
            >
              <IconClose className="h-[19px] w-[19px]" />
            </button>
          )}
        </div>
        {menu === null ? (
          <div className="flex h-12 items-center gap-4" aria-hidden>
            {[42, 28, 56, 53, 49].map((w, i) => (
              <span key={i} className="gm-bone h-3.5 !rounded-full" style={{ width: w }} />
            ))}
          </div>
        ) : searching ? (
          <div className="h-3" />
        ) : categories.length > 1 ? (
          <nav aria-label={t("Kategori menu", "Menu categories")}>
            <div ref={tabRowRef} className="gm-tabs has-slide">
              <SlideIndicator className="gm-tab-line" watch={`${activeTab}:${lang}:${categories.length}`} />
              {[null, ...categories.map((c) => c.name)].map((name) => (
                <button
                  key={name ?? "*"}
                  type="button"
                  data-slide-active={name === activeTab}
                  aria-current={name === activeTab ? "true" : undefined}
                  onClick={() => goTab(name)}
                  className="gm-tab"
                >
                  {name ?? t("Semua", "All")}
                </button>
              ))}
            </div>
          </nav>
        ) : (
          <div className="h-3" />
        )}
      </div>

      {/* While the bag is open it is said there (MenuCartSheet). */}
      {notice && !checkout && (
        <div role="status" className="gm-notice mt-2" data-tone="warn">
          <p className="min-w-0 flex-1">{notice}</p>
          <button type="button" onClick={() => setNotice(null)} aria-label={t("Tutup pemberitahuan", "Dismiss notice")}>
            <IconClose className="h-[18px] w-[18px]" />
          </button>
        </div>
      )}

      {menu === null ? (
        <div className="grid grid-cols-2 gap-3 pt-2" aria-busy="true" aria-label={t("Memuat menu", "Loading menu")}>
          <div className="gm-bone col-span-2 h-[204px]" />
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="gm-bone h-[214px]" />
          ))}
        </div>
      ) : menu.items.length === 0 ? (
        <div className="mt-8">
          <p className="text-[21px] font-bold tracking-[-0.02em]">{t("Menu belum tersedia", "No menu items yet")}</p>
          <p className="mt-1 text-[15px] font-medium leading-[21px] text-[#555860]">
            {t("Silakan tanya kasir untuk daftar menu hari ini.", "Please ask at the counter for today's menu.")}
          </p>
        </div>
      ) : searching ? (
        items.length === 0 ? (
          <div className="mt-5">
            <p className="text-[21px] font-bold tracking-[-0.02em]">
              {t(`Tidak ada "${search.trim()}"`, `No matches for "${search.trim()}"`)}
            </p>
            <p className="mt-1 text-[15px] font-medium leading-[21px] text-[#555860]">
              {t(
                "Coba kata lain, atau langsung pilih kategori di bawah.",
                "Try another keyword, or jump to a category below."
              )}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {[null, ...categories.map((c) => c.name)].map((name) => (
                <button
                  key={name ?? "*"}
                  type="button"
                  onClick={() => {
                    closeSearch();
                    goTab(name);
                  }}
                  className="gm-press min-h-[44px] rounded-full bg-white px-[18px] text-[15px] font-[620]"
                >
                  {name ?? t("Semua", "All")}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {q && (
              <p className="gm-aside mb-1" role="status">
                {items.length} {isEn ? (items.length === 1 ? "result" : "results") : "menu ditemukan"}
              </p>
            )}
            <ul>
              {items.map((item) => {
                const f = facts(item);
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      disabled={!item.available}
                      onClick={f.open}
                      className="gm-press flex min-h-[66px] w-full items-center gap-3.5 text-left"
                    >
                      <DishPhoto
                        name={item.name}
                        size={54}
                        dim={!item.available}
                        className="h-[54px] w-[54px] rounded-xl"
                      />
                      <span className={`min-w-0 flex-1 ${item.available ? "" : "text-[#555860]"}`}>
                        <b className="block text-[17px] font-[650] leading-[21px] tracking-[-0.01em]">{item.name}</b>
                        <span className="mt-0.5 block truncate text-[15px] font-medium leading-[19px] text-[#555860]">
                          {f.priceText}
                          {f.promo && <span className="font-[620] text-[color:var(--good)]"> · {f.promo}</span>}
                          {f.summary ? ` · ${f.summary}` : ""}
                        </span>
                        {f.freeOut && <span className="mt-0.5 block text-[14px] font-[620] leading-[18px] text-[color:var(--warn)]">{f.freeOut}</span>}
                      </span>
                      {!item.available ? (
                        <span className="text-[14px] font-bold text-[#555860]">{t("Habis", "Sold out")}</span>
                      ) : f.inBag > 0 ? (
                        <span
                          key={f.inBag}
                          className="flex h-8 min-w-8 items-center justify-center rounded-full bg-[color:var(--accent)] px-2 text-[15px] font-bold text-white"
                        >
                          {f.inBag}
                        </span>
                      ) : (
                        <IconChevronRight className="h-5 w-5 shrink-0 text-[color:var(--accent)]" />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )
      ) : (
        <ul key={activeTab ?? "*"} className="gm-grid pt-2">
          {shown.map((item, i) => dishCard(item, isWide(i, shown.length)))}
        </ul>
      )}

      {cart.length > 0 && !checkout && (
        <div className="gm-dock">
          <button
            type="button"
            onClick={() => {
              setSubmitError(null);
              setCheckout(true);
            }}
            aria-label={t(
              `Lihat pesanan, ${count} item, ${formatRupiah(estimate)}`,
              `View order, ${count} ${count === 1 ? "item" : "items"}, ${formatRupiah(estimate)}`
            )}
            className="gm-bar gm-press"
            data-long={`${count} item · ${formatRupiah(estimate)}`.length > 22}
          >
            <span className="min-w-0 text-left">
              <span className="flex items-baseline gap-[5px] whitespace-nowrap">
                <span key={count} className="gm-tick">
                  {count}
                </span>
                <span>{isEn ? (count === 1 ? "item" : "items") : "item"} ·</span>
                <Figure value={estimate} quick />
              </span>
              {justAdded && (
                <small key={justAdded.n} className="gm-swap">
                  <IconCheck className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{justAdded.text}</span>
                </small>
              )}
            </span>
            <span className="shrink-0">{t("Lihat pesanan", "View order")}</span>
          </button>
        </div>
      )}

      <p className="sr-only" aria-live="polite">
        {justAdded ? t(`${justAdded.text} ditambahkan`, `${justAdded.text} added`) : ""}
      </p>

      {lastPicker.current && (
        <MenuItemSheet
          open={picker !== null}
          sessionKey={`${lastPicker.current.seq}:${lastPicker.current.item.id}:${lastPicker.current.editUid ?? "new"}`}
          product={lastPicker.current.item}
          promo={lastPicker.current.item.promos?.join(", ") || null}
          freeOut={lastPicker.current.item.free_out?.length ? freeOutText(lastPicker.current.item.free_out, isEn) : null}
          promoPrice={lastPicker.current.item.promo_price != null ? Number(lastPicker.current.item.promo_price) : null}
          promoOff={(sel) => promoOff(lastPicker.current!.item, sel)}
          initial={lastPicker.current.initial}
          businessName={menu?.business_name ?? ""}
          editing={lastPicker.current.editUid !== null}
          onSubmit={(sel) => {
            if (picker) putLine(picker.item, sel, picker.editUid);
            setPicker(null);
            closeSearch();
          }}
          onRemove={() => {
            if (picker?.editUid) changeQty(picker.editUid, -999);
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}

      <MenuCartSheet
        open={checkout}
        cart={cart}
        adding={adding}
        orderType={orderType}
        table={table}
        name={name}
        note={note}
        quote={quote}
        quoteError={quoteError}
        submitError={submitError}
        notice={notice}
        onNoticeRead={() => setNotice(null)}
        busy={busy}
        onClose={() => !busy && setCheckout(false)}
        onEditLine={(l) => openPicker(l.item, l.uid, lineSelection(l))}
        onChangeQty={changeQty}
        onOrderType={setOrderType}
        onTable={setTable}
        onName={setName}
        onNote={setNote}
        onRetryQuote={() => {
          setQuoteError(null);
          setQuoteTick((n) => n + 1);
        }}
        onSubmit={() => void send()}
      />
    </main>
  );
}
