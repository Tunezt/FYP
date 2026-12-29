"use client";

import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { already, api, ApiError, endSaves, LOOK_AGAIN, POS_TOKEN_KEY, sayFailure, type Seen, whenAt } from "@/lib/api";
import { Select } from "@/components/Select";
import { missingText } from "@/components/FormHint";
import { BigFigure, Figure, FreeOutNote, Hint, IconMinus, MoneyField, orderTitle, Sheet, SheetBody, StepHeader, Stepper, tableName, Tick, TillBrand } from "@/components/pos/parts";
import { Arriving, SETTLE_MS } from "@/components/taps";
import { payParts, type PayMode } from "@/lib/pay-parts";
import { keepPay, NOTHING_TYPED, payWay, renameOrder, payOf, typeFor, type PayTyped, type TypedByOrder } from "@/lib/pay-typed";
import { PosPhoto } from "@/components/pos/PosPhoto";
import { PosProductPicker } from "@/components/pos/PosProductPicker";
import { IconAlert, IconArrowDown, IconArrowUp, IconCheck, IconChevronDown, IconClose, IconLock, IconPlus, IconPrinter, IconSearch, IconWallet } from "@/components/icons";
import { SavedEarlier } from "@/components/SavedEarlier";
import { ThemeToggle } from "@/components/ThemeToggle";
import { formatQty, formatRupiah, initials } from "@/lib/format";
import { cafeBusinessDay, isEarlierDay, setCafeClock } from "@/lib/cafe-clock";
import { asksNow, goesOn, withGoOn } from "@/lib/old-shift";
import { shortDateLabel, weekdayLabel } from "@/lib/dates";
import { useOpening, useStayAwake, useTryAgain } from "@/lib/hooks";
import { translateApiError, useLang, type Lang } from "@/lib/i18n";
import { printerLabel } from "@/lib/printer";
import { isOut, keepSame, leftOf, roomFor, stepQty } from "@/lib/still-there";
import {
  displayName,
  freshSelection,
  identityKey,
  isQuickAdd,
  selectedModifiers,
  selectedVariant,
  type Modifier,
  type Selection,
  type Variant,
} from "@/lib/choices";
import {
  clockTime,
  groupByCategory,
  needsSending,
  newRef,
  orderHeading,
  orderLabel,
  paymentLabel,
  printKindLabel,
  sameTable,
  serviceLabel,
  taxLineLabel,
  type ActiveLine,
  type ActiveOrder,
  type FreeOut,
  type PosItem,
  type PromoShort,
} from "@/lib/pos";
import { OrderPanel, type PanelContext, type SentPanelLine } from "@/components/pos/OrderPanel";
import { ActiveOrders, type ActiveActions } from "@/components/pos/ActiveOrders";
import { TransactionsView, type Receipt } from "@/components/pos/Receipts";
import { ReceiptChoiceSheet } from "@/components/pos/ReceiptChoice";
import { changeBreakdown, IDR_NOTES, quickCashOptions } from "@/components/pos/posMoney";
import { itemNoteKind, quickNotesFor, toggleQuickNote } from "@/components/pos/posNotes";
import { useQuote } from "@/components/pos/useQuote";
import { changesText, fieldsText, listItems, mergeOrder, takeOut } from "@/components/pos/orderSync";
import { readDraft, writeDraft, type TillDraft, type Unsure } from "@/components/pos/tillDraft";
import {
  BrowserPrintSheet,
  printStatusMeta,
  PrintJobRow,
  PrintQueueSheet,
  usePrintQueue,
  type PrintJob,
} from "@/components/pos/PrintQueue";

type Item = PosItem;

// A cart line is an item at one size with its chosen modifiers and a
// preparation note; lines merge only when all of them match (svc-1). Its uid is
// its name on the server too, from the first time it is saved (kasir-4), and it
// says if a guest added it (bill-2).
type CartLine = {
  uid: string;
  item: Item;
  variant: Variant | null;
  modifiers: Modifier[];
  qty: number;
  discount: number;
  notes: string;
  guest?: string | null;
};

type OrderResult = {
  id: string;
  total: string;
  points_earned: number;
  lines: { item_id: string; variant_id: string | null; item_name: string; quantity: string; modifiers: { name: string }[] }[];
  payments: { method: string; amount: string; reference?: string | null; tendered?: string | null }[];
  parent_number: string | null;
  order_no: string;
  batch_no: number;
  bonus_out?: FreeOut[];
};

type Quote = {
  subtotal: string;
  discount_total: string;
  promo_total: string;
  promos: { promo_id: string; name: string; amount: string; bonus_quantity: string }[];
  voucher_total: string;
  voucher_code: string | null;
  voucher_error: string | null;
  service_charge: string;
  delivery_fee: string;
  tax_total: string;
  tax_inclusive: boolean;
  tax_label?: string;
  tax_rate?: string;
  rounding: string;
  total: string;
  discount_requires_pin: boolean;
  priced_at?: string | null;
  bonus_out?: FreeOut[];
  promos_short?: PromoShort[];
  /** What the payment would refuse for want of stock, in words. Not sent by an older server. */
  short?: string[];
  /** The lines asked for, in the same order, then the free items a promo adds. */
  lines?: { item_id: string; unit_price: string; quantity: string; gross: string; is_bonus: boolean; promo_name: string | null }[];
};

// till-9: "app" — an ojol order the customer already paid in GoFood/Grab/Shopee.
type PosConfig = { require_shift: boolean; receipt_mode: "always" | "ask"; whatsapp_receipts: boolean; language_preference?: string; timezone?: string | null; day_start_hour?: number };
type Shift = {
  id: string;
  staff_name: string;
  status: "open" | "closed";
  opening_float: string;
  opened_at: string;
  cash_sales: string;
  cash_refunds: string;
  cash_in: string;
  cash_out: string;
  expected_cash: string | null;
  counted_cash: string | null;
  variance: string | null;
  notes: string | null;
};
type CashKind = "cash_in" | "petty_cash" | "supplier_payment" | "bank_drop";
type SupplierLite = { id: string; name: string };
type CustomerLite = { id: string; name: string; phone: string | null; visits: number; points_balance: number; points_value: string };
type Loyalty = { is_active: boolean; rupiah_per_point: string; point_value: string; min_redeem_points: number };

/** The answer to "did this submission arrive?" (kasir-5). */
type Submission = { id: string; order_no: string; batch_no: number; order_type: string; table_label: string | null; status: "open" | "completed" | "voided" | "refunded"; total: string };

/** What the order panel is working on. `open` carries the order as the server
 *  last gave it (`seen`), its revision, and a fingerprint of that version, so
 *  "ada perubahan" is true exactly when saving would change something. On a table's bill the panel
 *  edits only the unsent lines; the sent ones are shown, locked (bill-3). */
type Ctx =
  | { kind: "new" }
  | { kind: "open"; id: string; rev: number; title: string; order: string | null; source: "pos" | "menu"; baseline: string; seen: ActiveOrder };

type View = "new" | "active" | "history";

/** The old shifts this till was told to go on with today (lib/old-shift.ts). */
const GO_ON = "wp_pos_old_shift";
const storedGoOn = () => {
  try {
    return localStorage.getItem(GO_ON);
  } catch {
    return null;
  }
};
const goOn = (shift: string) => {
  try {
    localStorage.setItem(GO_ON, withGoOn(storedGoOn(), shift, cafeBusinessDay()));
  } catch {
    /* no storage: asked again at the next sign-in */
  }
};

const lineKey = (l: CartLine) => identityKey(l.item.id, l.variant?.id ?? null, l.modifiers.map((m) => m.id), l.notes);
const linePrice = (l: CartLine) =>
  Number(l.variant?.sell_price ?? l.item.sell_price) + l.modifiers.reduce((s, m) => s + Number(m.price_delta), 0);
const lineSelection = (l: CartLine): Selection => {
  const chosen: Record<string, string[]> = {};
  for (const g of l.item.modifier_groups) {
    const ids = l.modifiers.filter((m) => g.modifiers.some((x) => x.id === m.id)).map((m) => m.id);
    if (ids.length) chosen[g.id] = ids;
  }
  return { variantId: l.variant?.id ?? null, chosen, qty: l.qty, notes: l.notes };
};
const lineBody = (l: CartLine) => ({
  item_id: l.item.id,
  variant_id: l.variant?.id ?? null,
  modifier_ids: l.modifiers.map((m) => m.id),
  quantity: l.qty,
  notes: l.notes || null,
});
/** For an order that stays open. The server keeps the uid of each line and
 *  takes the same one only once, so a repeated send cannot make a dish twice. */
const cartBody = (cart: CartLine[]) => cart.map((l) => ({ ...lineBody(l), uid: l.uid, line_discount: l.discount }));
const sentBody = (lines: ActiveLine[]) =>
  lines
    .filter((l) => l.item_id)
    .map((l) => ({
      item_id: l.item_id,
      variant_id: l.variant_id,
      modifier_ids: l.modifier_ids,
      quantity: Number(l.quantity),
      notes: l.notes,
      uid: l.uid,
      line_discount: Number(l.line_discount ?? 0),
    }));
/** A line and what the cashier took off it: a changed discount is a change too. */
const discountedKey = (l: CartLine) => `${lineKey(l)}−${l.discount}`;
const fingerprint = (cart: CartLine[], orderType: string, guest: string, table: string) =>
  JSON.stringify([cart.map((l) => `${discountedKey(l)}×${l.qty}`).sort(), orderType, guest.trim(), table.trim()]);
/** A discount never outgrows its line when that gets smaller or cheaper. */
const withinPrice = (l: CartLine): CartLine => ({ ...l, discount: Math.min(l.discount, linePrice(l) * l.qty) });

const cartSig = (cart: CartLine[]) => JSON.stringify(cart.map((l) => `${lineKey(l)}×${l.qty}`).sort());

const lineName = (l: CartLine) => displayName(l.item, l.variant);
const named = (cart: CartLine[]) => listItems(cart.map((l) => ({ name: lineName(l), qty: l.qty })));
const pieces = (rows: { quantity: string }[]) => rows.reduce((n, l) => n + Number(l.quantity), 0);
/** A line the way a receipt prints it: receipts carry names, not ids. */
const printedKey = (name: string, size: string | null | undefined, mods: string[], notes: string | null) => JSON.stringify([name, size ?? null, [...mods].sort(), notes ?? ""]);
/** What a receipt says was sold, in the same words. */
const soldOn = (r: Receipt) =>
  r.lines.filter((l) => Number(l.quantity) > 0).map((l) => ({ key: printedKey(l.name, l.size, l.modifiers.map((m) => m.name), l.notes), qty: Number(l.quantity) }));
const printed = (l: CartLine) => printedKey(l.item.name, l.item.variants.length > 1 ? l.variant?.name : null, l.modifiers.map((m) => m.name), l.notes);
const soldKey = (item: string, variant: string | null, mods: string[]) => JSON.stringify([item, variant, [...mods].sort()]);
/** A difference of less than a rupiah is change nobody can hand over (kasir-4).
 *  Only for the words on screen: the exact figure is what is stored. */
const shownVariance = (v: number) => (Math.abs(v) < 1 ? 0 : v);

// till-9: the till offers three. "pickup" is shown as Ojol (an online-delivery
// app's driver collects it); the café's own delivery is not offered here.
const NEW_TYPES = ["dine_in", "takeaway", "pickup"];
const HELD_TYPES = NEW_TYPES;

/** What the owner changes and what other tills sell shows on a till that stands
 *  idle too. An answer never lands under a finger: the rows would move between
 *  the press and the tap. */
const MENU_EVERY_MS = 20_000;
const HAND_AWAY_MS = 700;
const heldType = (type: string) => (HELD_TYPES.includes(type) ? type : "takeaway");

/** One product on the till's menu, in a section or in search results. There are
 *  dozens of them, and every tap and letter draws the screen: only a product
 *  whose own things changed is drawn again. */
const ProductRow = memo(function ProductRow({ item, inCart, onOpen }: { item: PosItem; inCart: number; onOpen: (item: PosItem) => void }) {
  const { t } = useLang();
  const stock = leftOf(item);
  const out = isOut(item);
  const low = !item.made_to_order && !out && stock <= Number(item.reorder_threshold);
  const asks = !isQuickAdd(item);
  const minPrice = item.variants.length > 1 ? Math.min(...item.variants.map((v) => Number(v.sell_price))) : Number(item.sell_price);
  return (
    <button
      type="button"
      disabled={out}
      title={item.name}
      data-selected={inCart > 0 || undefined}
      data-soldout={out || undefined}
      onClick={() => onOpen(item)}
      className="till-prod"
    >
      <PosPhoto name={item.name} dim={out} />
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-[17px] font-semibold leading-snug tracking-[-0.01em]">{item.name}</span>
        <span className="mt-0.5 block text-[15px] font-semibold tabular-nums">
          {item.variants.length > 1 ? t("dari ", "from ") : ""}
          {formatRupiah(item.variants.length > 1 ? minPrice : item.sell_price)}
        </span>
        {low ? (
          <span className="-ml-0.5 mt-1 inline-block rounded-full bg-[color:var(--warn-bg)] px-2 py-px text-[14px] font-semibold tabular-nums text-[color:var(--warn)]">{t(`Sisa ${formatQty(stock)}`, `${formatQty(stock)} left`)}</span>
        ) : asks && !out ? (
          <span className="ink-soft mt-0.5 block text-[14px] font-medium">{t("Ada pilihan", "Has options")}</span>
        ) : null}
      </span>
      {out ? (
        <span className="till-pill" data-tone="bad">{t("Habis", "Out")}</span>
      ) : inCart > 0 ? (
        <span key={inCart} className="till-count tabular-nums">
          {inCart}
        </span>
      ) : (
        <span className="till-add" aria-hidden>
          <IconPlus className="h-5 w-5" />
        </span>
      )}
    </button>
  );
});

export function SellScreen({
  posToken,
  pairingToken,
  staffId,
  staffName,
  businessName,
  onLock,
}: {
  posToken: string | null;
  pairingToken: string;
  staffId: string;
  staffName: string;
  businessName: string;
  onLock: () => void;
}) {
  const { lang, isEn, syncLang, t } = useLang();
  const locale = isEn ? "en-US" : "id-ID";
  const token = posToken ?? (typeof window !== "undefined" ? localStorage.getItem(POS_TOKEN_KEY) : null);
  const [view, setView] = useState<View>("new");

  // ── Catalogue ────────────────────────────────────────────────────────────
  const [items, setItems] = useState<Item[] | null>(null);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const itemsSeen = useRef<Seen>(null);
  const itemsAsked = useRef(0);
  const itemsShown = useRef(0); // the request whose answer is on the screen: an older one that comes later is dropped
  const touched = useRef(0); // when the screen was last pressed; ahead of the clock while a finger is on it
  const readItems = useCallback(async (quiet: boolean) => {
    const seq = ++itemsAsked.current;
    try {
      const rows = await api<Item[]>("/pos/items", { token, seen: itemsSeen });
      while (quiet && Date.now() - touched.current < HAND_AWAY_MS) await new Promise((go) => window.setTimeout(go, HAND_AWAY_MS));
      if (seq < itemsShown.current) return;
      itemsShown.current = seq;
      setItems((before) => keepSame(before, rows));
      setItemsError(null);
    } catch (e: unknown) {
      // The menu on the screen still sells; the line under it says that the connection is gone.
      if (!quiet && seq > itemsShown.current) setItemsError(sayFailure(e, t("Menu tidak bisa dimuat — periksa koneksi.", "Could not load menu — check connection.")));
    }
  }, [token, t]);
  const loadItems = useCallback(() => void readItems(false), [readItems]);
  useEffect(loadItems, [loadItems]);
  useEffect(() => {
    const look = () => document.visibilityState === "visible" && void readItems(true);
    const down = () => (touched.current = Date.now() + 5_000);
    const up = () => (touched.current = Date.now());
    const id = window.setInterval(look, MENU_EVERY_MS);
    document.addEventListener("visibilitychange", look);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [readItems]);
  const sellable = useMemo(() => (items ?? []).filter((i) => Number(i.sell_price) > 0), [items]);
  const visible = useMemo(() => {
    const q = search.trim().toLocaleLowerCase(locale);
    return q ? sellable.filter((i) => i.name.toLocaleLowerCase(locale).includes(q)) : sellable;
  }, [sellable, search, locale]);
  const itemById = useMemo(() => new Map((items ?? []).map((i) => [i.id, i])), [items]);
  // till-10: the menu read by section, like the café's own menu board.
  const groups = useMemo(() => groupByCategory(sellable, lang), [sellable, lang]);
  const [category, setCategory] = useState<string | null>(null);
  const activeCategory = category && groups.some((g) => g.name === category) ? category : null;
  const menu = useMemo(
    () => (search.trim() ? visible : groups.filter((g) => activeCategory === null || g.name === activeCategory).flatMap((g) => g.items)),
    [search, visible, groups, activeCategory]
  );
  // The pressed section and the typed letter show at once; dozens of dishes follow a moment later.
  const shown = useDeferredValue(menu);

  // ── The order being built ───────────────────────────────────────────────
  const [ctx, setCtx] = useState<Ctx>({ kind: "new" });
  // Whose order this is. Everything typed for a payment is kept under that name,
  // so another order on the panel starts with nothing, whichever way it came.
  const [newOrder, setNewOrder] = useState(newRef);
  const orderKey = ctx.kind === "open" ? ctx.id : newOrder;
  const [byOrder, setByOrder] = useState<TypedByOrder<CustomerLite>>({});
  const pay = payOf(byOrder, orderKey);
  const { cashPart, tendered, customer, customerQuery, customerNew, usePoints, voucherCode, billDiscount, managerPin, deliveryAddress, deliveryPhone } = pay;
  /** `order` is the one that was on the panel when this was asked, also when the answer comes later. */
  const typePay = (change: Partial<PayTyped<CustomerLite>>, order = orderKey) => setByOrder((all) => typeFor(all, order, change));
  /** The order on the panel is on the server now, as `saved`: it is still the same one. */
  const nowSaved = (saved: ActiveOrder) => setByOrder((all) => renameOrder(all, orderKey, saved.id));
  const [cart, setCart] = useState<CartLine[]>([]);
  const [sentLines, setSentLines] = useState<ActiveLine[]>([]);
  // till-4 (decision 1): no type until the cashier taps one, so a pre-selected
  // "Makan di sini" can never be sent by accident. "" = not chosen yet.
  const [orderType, setOrderType] = useState("");
  const [guestName, setGuestName] = useState("");
  const [tableLabel, setTableLabel] = useState("");
  const [externalRef, setExternalRef] = useState("");
  const [picker, setPicker] = useState<{ item: Item; editUid: string | null; initial: Selection } | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; bad: boolean } | null>(null);
  const holdRef = useRef(newRef());
  const payRef = useRef(newRef());
  // kasir-4: what changed on the server while the cashier was working. Stays
  // until it is read, or until the order is done.
  const [syncNote, setSyncNote] = useState<string | null>(null);
  // kasir-5: most notes are about the items on the panel, and are over once
  // those change. One about something that is done stays until it is read.
  const noteStays = useRef(false);
  const noteCart = useRef<string | null>(null);
  function tell(text: string, stays = false) {
    noteStays.current = stays;
    noteCart.current = null;
    setSyncNote(text);
  }
  useEffect(() => {
    if (!syncNote) return;
    const now = cartSig(cart);
    if (noteCart.current === null) noteCart.current = now;
    else if (!noteStays.current && noteCart.current !== now) setSyncNote(null);
  }, [cart, syncNote]);
  // A request that got no answer may still have arrived. `doubt` is the same
  // fact for the screen (kasir-5): it stays said for as long as it is true.
  const unsure = useRef<Unsure>(null);
  const [doubt, setDoubt] = useState<Unsure>(null);
  function setUnsure(kind: Unsure) {
    unsure.current = kind;
    setDoubt(kind);
  }
  // What had no answer yet when the present press was made.
  const earlier = useRef<Unsure>(null);
  // What was on the panel at the first payment that got no answer.
  const firstPaid = useRef<string | null>(null);

  /** How many a line of this item and size can hold next to `others`, the lines of the order without it. */
  const room = (item: Item, sizeId: string | null, others: CartLine[]) =>
    roomFor(
      item,
      sizeId,
      others.filter((l) => l.item.id === item.id).map((l) => ({ sizeId: l.variant?.id ?? null, qty: l.qty })),
      sentLines.filter((l) => l.item_id === item.id).reduce((n, l) => n + Number(l.quantity), 0)
    );
  const dirty = ctx.kind === "open" && fingerprint(cart, orderType, guestName, tableLabel) !== ctx.baseline;
  // A bill whose items are all sent can still get another table or name.
  const hasWork = (cart.length > 0 || sentLines.length > 0) && (ctx.kind !== "open" || dirty);
  const tableBill = orderType === "dine_in";
  // Bar and kitchen have this bill on paper: its table changes only when somebody
  // says so (Simpan, Kirim, or the question), never by itself on the way elsewhere.
  const sentTable = ctx.kind === "open" && tableBill && sentLines.length > 0 ? ctx.seen.table_label ?? "" : null;
  const tableUnsaved = sentTable !== null && !sameTable(tableLabel, sentTable);
  // What is on the panel at this moment, for code that waited for an answer.
  const live = useRef({ ctx, cart, orderType, guestName, tableLabel, externalRef, pay });
  live.current = { ctx, cart, orderType, guestName, tableLabel, externalRef, pay };

  const showToast = useCallback((text: string, bad = false) => {
    const next = { text, bad };
    setToast(next);
    // Bad news stays long enough to be read twice.
    window.setTimeout(() => setToast((cur) => (cur === next ? null : cur)), bad ? 6000 : 3500);
  }, []);
  // The next item is on its way in: old good news makes room for its line.
  const cartLines = useRef(0);
  useEffect(() => {
    if (cart.length > cartLines.current) setToast((cur) => (cur?.bad ? cur : null));
    cartLines.current = cart.length;
  }, [cart.length]);

  function resetOrder() {
    setCart([]);
    setSentLines([]);
    setCtx({ kind: "new" });
    setNewOrder(newRef());
    setOrderType("");
    setGuestName("");
    setTableLabel("");
    setExternalRef("");
    setPanelError(null);
    setSyncNote(null);
    holdRef.current = newRef();
    payRef.current = newRef();
    firstPaid.current = null;
    setUnsure(null);
  }

  function putInCart(item: Item, sel: Selection, replaceUid: string | null) {
    setPanelError(null);
    setCart((c) => {
      const base = replaceUid ? c.filter((l) => l.uid !== replaceUid) : c;
      const draft: CartLine = {
        uid: replaceUid ?? newRef(),
        item,
        variant: selectedVariant(item, sel),
        modifiers: selectedModifiers(item, sel),
        qty: sel.qty,
        discount: replaceUid ? c.find((l) => l.uid === replaceUid)?.discount ?? 0 : 0,
        notes: sel.notes.trim(),
      };
      const key = lineKey(draft);
      const most = room(item, draft.variant?.id ?? null, base.filter((l) => lineKey(l) !== key));
      const existing = base.find((l) => lineKey(l) === key);
      if (existing) return base.map((l) => (l === existing ? { ...l, qty: stepQty(l.qty, draft.qty, most) } : l));
      const at = replaceUid ? c.findIndex((l) => l.uid === replaceUid) : -1;
      const next = withinPrice({ ...draft, qty: Math.min(most, draft.qty) });
      if (next.qty <= 0) return unsure.current ? c : base; // never emptied without asking the server
      return at >= 0 ? [...base.slice(0, at), next, ...base.slice(at)] : [...base, next];
    });
  }

  function openProduct(item: Item) {
    if (kept) return; // the unfinished order comes back first
    if (isQuickAdd(item)) {
      putInCart(item, freshSelection(item), null);
      return;
    }
    setPicker({ item, editUid: null, initial: freshSelection(item) });
  }
  const openNow = useRef(openProduct);
  openNow.current = openProduct;
  const onOpen = useCallback((item: Item) => openNow.current(item), []);

  function changeQty(uid: string, delta: number) {
    // Taking the last item off empties the order too: the same question first.
    if (unsure.current && ctx.kind === "new" && cart.length === 1 && cart[0].uid === uid && cart[0].qty + delta <= 0) return void closePanelWork();
    setCart((c) =>
      c
        .map((l) => {
          if (l.uid !== uid) return l;
          return withinPrice({ ...l, qty: stepQty(l.qty, delta, room(l.item, l.variant?.id ?? null, c.filter((o) => o.uid !== uid))) });
        })
        .filter((l) => l.qty > 0)
    );
  }

  // ── Server pricing (M7-T4b): the panel never adds tax itself ──────────────
  const managerPinRef = useRef<HTMLInputElement>(null);
  const pricing = useQuote<Quote>(
    cart.length === 0 && sentLines.length === 0
      ? null
      : {
          lines: [...sentBody(sentLines), ...cartBody(cart)],
          bill_discount: Number(billDiscount || 0),
          voucher_code: voucherCode.trim() || null,
          order_type: orderType || undefined,
          // An open bill keeps the promos its items were ordered with.
          order_id: ctx.kind === "open" ? ctx.id : null,
        },
    orderKey,
    token,
    () => setPanelError(null)
  );
  const quote = pricing.shown;
  const quoting = pricing.state === "brief";
  // Without the server's total there is no total: menu prices added up leave out
  // the tax, and somebody would be told the wrong amount.
  const totalKnown = quote !== null;
  // The moment this total was worked out: a promo that ends while the customer
  // is getting the money out still counts, one that starts then does not.
  const pricedAt = pricing.fresh?.priced_at ?? null;
  const bonusLines = (quote?.lines ?? [])
    .filter((l) => l.is_bonus)
    .map((l, i) => ({ key: `b${i}`, qty: Number(l.quantity), title: itemById.get(l.item_id)?.name ?? l.promo_name ?? "Promo", promo: l.promo_name ?? "", total: Number(l.gross) }));

  // The owner changed a price while this order was being typed: the server
  // charges the new one, so the menu and the lines here follow, and it is said.
  const movedKey = useRef("");
  useEffect(() => {
    const at = sentBody(sentLines).length;
    const priced = pricing.fresh?.lines?.filter((l) => !l.is_bonus);
    if (!priced || priced.length !== at + cart.length) return;
    const moved = cart.flatMap((l, i) => (Number(priced[at + i].unit_price) === linePrice(l) ? [] : [{ l, now: Number(priced[at + i].unit_price) }]));
    const key = moved.map((m) => `${m.l.uid}:${m.now}`).join();
    if (!key || key === movedKey.current) return;
    movedKey.current = key;
    loadItems();
    const list = moved.map((m) => `${lineName(m.l)} ${formatRupiah(linePrice(m.l))} → ${formatRupiah(m.now)}`).join(", ");
    tell(t(`Harga berubah: ${list}.`, `Price changed: ${list}.`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pricing.fresh]);
  useEffect(() => {
    const asNow = (l: CartLine) => {
      const item = itemById.get(l.item.id);
      if (!item || item === l.item) return l;
      const mods = item.modifier_groups.flatMap((g) => g.modifiers);
      return {
        ...l,
        item,
        variant: l.variant && (item.variants.find((v) => v.id === l.variant!.id) ?? l.variant),
        modifiers: l.modifiers.map((m) => mods.find((x) => x.id === m.id) ?? m),
      };
    };
    setCart((c) => {
      const next = c.map(asNow);
      return next.some((l, i) => l !== c[i]) ? next : c;
    });
    // The menu came in by itself and a dish on this order is not what it was:
    // the total, and whether there is still enough of it, are asked again.
    const changed = cart.map((l) => ({ l, now: asNow(l) })).filter(({ l, now }) => l !== now);
    if (!changed.length) return;
    const moved = changed.filter(({ l, now }) => linePrice(l) !== linePrice(now));
    const key = moved.map(({ l, now }) => `${l.uid}:${linePrice(now)}`).join();
    if (key && key !== movedKey.current) {
      movedKey.current = key;
      const list = moved.map(({ l, now }) => `${lineName(l)} ${formatRupiah(linePrice(l))} → ${formatRupiah(linePrice(now))}`).join(", ");
      tell(t(`Harga berubah: ${list}.`, `Price changed: ${list}.`));
    }
    pricing.recheck();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemById]);
  const cartTotal = Number(quote?.total ?? 0);
  // Refused with a reason (discount too large, wrong voucher): nothing is being worked out any more.
  const waiting = pricing.failed?.detail ? "–" : t("Menghitung…", "Calculating…");
  const quoteError =
    pricing.failed &&
    (pricing.failed.detail ?? t("Total belum bisa dihitung — periksa koneksi. Dicoba lagi otomatis.", "Could not calculate total — check connection. Trying again automatically."));

  // Too little in stock for what is not sent yet: said in the cart, and no money
  // is asked for it. An order whose payment or send had no answer may still be
  // pressed: that press is how the till finds out what became of it.
  const shortText = quote?.short?.length ? quote.short.map((s) => translateApiError(s, lang)).join(" · ") : null;
  const stockBlocks = shortText !== null && doubt === null;
  // Nor is it said then: what is gone may have been taken by this very order.
  const shownShort = doubt === null ? shortText : null;

  // ── Active orders: polled, never pushed (café wifi) ──────────────────────
  const [active, setActive] = useState<ActiveOrder[] | null>(null);
  const [activeError, setActiveError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // till-8: a slow, older poll must not overwrite the list fetched right after
  // a save (the held order would vanish until the next poll). Only the answer
  // to the latest request is shown.
  const activeSeq = useRef(0);
  // On a line that swallows everything no request fails for half a minute, so
  // the first one without an answer counts, not the last.
  const askedSince = useRef<number | null>(null);
  const [lineDead, setLineDead] = useState(false);
  const lastGood = useRef<string | null>(null); // read only while `lineDead`, whose change draws the screen
  const activeSeen = useRef<Seen>(null);
  const loadActive = useCallback(async () => {
    const seq = ++activeSeq.current;
    if (askedSince.current === null) askedSince.current = Date.now();
    else if (Date.now() - askedSince.current > 12_000) setLineDead(true);
    try {
      const rows = await api<ActiveOrder[]>("/pos/active-orders", { token, seen: activeSeen });
      askedSince.current = null;
      setLineDead(false);
      lastGood.current = new Date().toISOString();
      if (seq !== activeSeq.current) return rows;
      setActive(rows);
      setActiveError(null);
      return rows;
    } catch (e: unknown) {
      // Keep the last good list on screen, and say it may be old.
      setLineDead(true);
      if (seq === activeSeq.current) setActiveError(sayFailure(e, t("Tidak bisa terhubung ke server", "Could not connect to the server")));
      return null;
    }
  }, [token, t]);
  useEffect(() => {
    void loadActive();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void loadActive();
    }, 6000);
    return () => clearInterval(id);
  }, [loadActive]);
  // Paper (prt-4): the queue, its sheet, and the manual browser fallback.
  const printQueue = usePrintQueue(token);
  const [printSheet, setPrintSheet] = useState(false);
  const [browserJob, setBrowserJob] = useState<string | null>(null);
  const [previewJob, setPreviewJob] = useState<string | null>(null); // till-13: "Lihat slip"
  async function printReceiptOf(orderId: string) {
    try {
      const jobs = await api<PrintJob[]>("/pos/print-jobs?scope=recent&printer=front", { token });
      const receipt = jobs.find((j) => j.order_id === orderId && j.kind === "receipt" && j.copy_kind === "original");
      if (!receipt) return showToast(t("Struk pesanan ini belum ada di antrean cetak.", "Receipt for this order is not in the print queue yet."), true);
      if (receipt.status === "pending" || receipt.status === "failed") setBrowserJob(receipt.id);
      else setPrintSheet(true);
    } catch (e: unknown) {
      showToast(sayFailure(e, t("Antrean cetak tidak bisa dimuat.", "Could not load print queue.")), true);
    }
  }
  const openOrders = (active ?? []).filter((o) => o.payment === "unpaid");
  const toSend = openOrders.filter(needsSending).length;

  // ── Holding, resuming, switching customers ───────────────────────────────
  const needTable = t("Isi nomor meja dulu — slip dan nota memakai nomor meja.", "Enter a table number first — tickets and table bills require one.");
  const [moving, setMoving] = useState<{ was: string; to: string; label: string; answer: (a: "move" | "stay" | null) => void } | null>(null);
  /** The typed table of a sent bill was never saved: move there, or stay? Null is back to the bill. */
  const askMove = () =>
    new Promise<"move" | "stay" | null>((done) =>
      setMoving({
        was: sentTable ?? "",
        to: tableLabel.trim(),
        label: ctx.kind === "open" ? orderLabel(ctx.seen, lang) : "",
        answer: (a) => {
          setMoving(null);
          done(a);
        },
      })
    );
  /** Save what is on the panel to the server, at `table`. Returns false (and says
   *  why) when it could not, so nobody's order is silently thrown away. */
  async function holdCurrent(quiet = false, table = tableLabel): Promise<boolean> {
    if (!hasWork || (ctx.kind === "open" && fingerprint(cart, orderType, guestName, table) === ctx.baseline)) return true;
    if (sentTable !== null && !table.trim()) {
      setPanelError(needTable);
      setView("new");
      return false;
    }
    if (!orderType) {
      setPanelError(t("Pilih jenis pesanan dulu — pesanan ini belum bisa disimpan.", "Choose an order type first — this order cannot be held yet."));
      setView("new");
      return false;
    }
    if (orderType === "delivery") {
      setPanelError(t("Pesanan antar dibayar langsung — tidak bisa disimpan untuk nanti.", "Delivery orders must be paid right away and cannot be held."));
      setView("new");
      return false;
    }
    if (payUnsure()) return false;
    const typed = cart;
    const again = begin("hold");
    setBusy(true);
    setPanelError(null);
    const heldText = (o: ActiveOrder, at: string | null = null) =>
      at
        ? t(`${orderLabel(o, lang)} sudah tersimpan pukul ${whenAt(at)} dari ketukan pertama — ada di Pesanan aktif`, `${orderLabel(o, lang)} was held by the first tap at ${whenAt(at)} — in Active orders`)
        : t(
        `${orderLabel(o, lang)} disimpan${o.guest_name ? ` · ${o.guest_name}` : ""} — ada di Pesanan aktif`,
        `${orderLabel(o, lang)} held${o.guest_name ? ` · ${o.guest_name}` : ""} — moved to Active orders`
      );
    // A new table is said by its name, so a typing mistake is seen at once.
    const sayMoved = (o: ActiveOrder) => {
      const at = o.table_label?.trim();
      if (ctx.kind !== "open" || !at || sameTable(at, ctx.seen.table_label)) return;
      showToast(t(`${orderLabel(o, lang)} pindah ke ${tableName(at, lang)}`, `${orderLabel(o, lang)} moved to ${tableName(at, lang)}`));
    };
    try {
      let saved: ActiveOrder;
      if (ctx.kind === "open") {
        saved = await api<ActiveOrder>(`/pos/open-orders/${ctx.id}`, {
          token,
          method: "PUT",
          body: { rev: ctx.rev, lines: cartBody(cart), priced_at: pricedAt, order_type: orderType, guest_name: guestName, table_label: table, external_ref: orderType === "pickup" ? externalRef : "" },
        });
      } else {
        saved = await api<ActiveOrder>("/pos/drafts", {
          token,
          body: {
            lines: cartBody(cart),
            priced_at: pricedAt,
            order_type: orderType,
            guest_name: guestName.trim() || null,
            table_label: orderType === "dine_in" ? tableLabel.trim() || null : null,
            client_ref: holdRef.current,
            external_ref: orderType === "pickup" ? externalRef.trim() || null : null,
          },
        });
      }
      setUnsure(null);
      nowSaved(saved);
      if (await movedOn(saved, typed)) return false;
      void loadActive();
      if (keepRest(saved, typed, again)) return false;
      showToast(heldText(saved, already(saved)));
      resetOrder();
      sayMoved(saved);
      return true;
    } catch (e: unknown) {
      answered(e);
      if (tooLate(e)) return false;
      const moved = await refused(e, "hold");
      if (moved === "saved") {
        // The first tap did save it; only its answer was lost.
        const now = live.current.ctx;
        if (now.kind === "open") showToast(heldText(now.seen));
        resetOrder();
        if (now.kind === "open") sayMoved(now.seen);
        void loadActive();
        return true;
      }
      if (moved !== "changed") {
        if (e instanceof ApiError && e.openBillId) setConflict({ billId: e.openBillId, message: e.detail });
        setPanelError(moved === "offline" ? offlineText : e instanceof ApiError ? e.detail : t("Koneksi terputus, belum pasti tersimpan. Tekan Simpan lagi. Tidak akan tersimpan dua kali.", "Connection lost, it may not have been saved. Tap Hold again. It will not be saved twice."));
      }
      if (!quiet) setDrawer(true);
      setView("new");
      void loadActive();
      return false;
    } finally {
      setBusy(false);
    }
  }

  /** A line from the server as the panel edits it. Null when it is off the menu. */
  function toCart(l: Pick<ActiveLine, "uid" | "item_id" | "variant_id" | "modifier_ids" | "quantity" | "notes" | "from_guest" | "guest_name" | "line_discount">): CartLine | null {
    const item = l.item_id ? itemById.get(l.item_id) : undefined;
    if (!item) return null;
    return {
      uid: l.uid ?? newRef(),
      item,
      variant: l.variant_id ? item.variants.find((v) => v.id === l.variant_id) ?? null : selectedVariant(item, freshSelection(item)),
      modifiers: item.modifier_groups.flatMap((g) => g.modifiers).filter((m) => l.modifier_ids.includes(m.id)),
      qty: Number(l.quantity),
      discount: Number(l.line_discount ?? 0),
      notes: l.notes ?? "",
      guest: l.from_guest ? `QR${l.guest_name ? ` · ${l.guest_name}` : ""}` : null,
    };
  }
  const offMenuText = (missing: string[]) =>
    missing.length
      ? t(
          `${missing.join(", ")} sudah tidak ada di menu — ganti atau hapus sebelum dibayar.`,
          `${missing.join(", ")} is no longer on the menu — replace or remove before checkout.`
        )
      : null;

  /** Show the server's order `o` with `lines` as its unsent part. */
  function showOrder(o: ActiveOrder, lines: CartLine[], fields: { type: string; guest: string; table: string; code: string }) {
    const unsent = o.lines.filter((l) => !l.sent_batch).map(toCart).filter((l): l is CartLine => l !== null);
    setCart(lines);
    setSentLines(o.lines.filter((l) => l.sent_batch));
    setOrderType(fields.type);
    setGuestName(fields.guest);
    setTableLabel(fields.table);
    setExternalRef(fields.code);
    const next = {
      kind: "open" as const,
      id: o.id,
      rev: o.rev,
      title: orderTitle(o, lang),
      // A table goes by its name, so its order number is said separately.
      order: o.order_type === "dine_in" && o.table_label?.trim() ? orderHeading(o, lang).sub : null,
      source: o.source,
      baseline: fingerprint(unsent, heldType(o.order_type), o.guest_name ?? "", o.table_label ?? ""),
      seen: o,
    };
    setCtx(next);
    return next;
  }

  /** Put an open order on the panel. The unsent lines become the editable cart;
   *  the sent ones are shown, locked. `keep` adds lines the cashier was
   *  building, e.g. when a table turned out to have a bill already. */
  function loadIntoPanel(o: ActiveOrder, keep: CartLine[] = []) {
    const unsent = o.lines.filter((l) => !l.sent_batch);
    const lines = unsent.map(toCart).filter((l): l is CartLine => l !== null);
    showOrder(o, [...lines, ...keep.map((l) => ({ ...l, uid: newRef() }))], {
      type: heldType(o.order_type),
      guest: o.guest_name ?? "",
      table: o.table_label ?? "",
      code: o.external_ref ?? "",
    });
    payRef.current = newRef();
    setUnsure(null);
    setSyncNote(null);
    setPanelError(offMenuText(unsent.filter((l) => !l.item_id || !itemById.has(l.item_id)).map((l) => l.name)));
    setView("new");
  }

  // ── Staying right when an answer is lost or the order moved on (kasir-4) ──
  const offlineText = t(
    "Pesanan ini berubah di server, tapi belum bisa dimuat ulang. Periksa koneksi, lalu coba lagi.",
    "This order changed on the server but could not be reloaded. Check connection, then try again."
  );
  /** A request is on its way: remember it, also through a reload. Says whether
   *  one before it is still without an answer. */
  function begin(kind: Exclude<Unsure, null>): boolean {
    earlier.current = unsure.current;
    // Saving a bill on the way to its payment does not settle the payment before it.
    setUnsure(earlier.current === "pay" ? "pay" : kind);
    saveDraft();
    return earlier.current !== null;
  }
  /** The café's own server said no: then this press did nothing. That says
   *  nothing about one before it that got no answer: that one stays uncertain.
   *  A login that ended says nothing about this press either. */
  function answered(e: unknown) {
    if (!(e instanceof ApiError) || !e.decided || e.status === 401) return;
    setUnsure(earlier.current);
    saveDraft();
  }
  /** The server had been asked about this reference, only its answer got lost:
   *  nothing was stored, and the next press starts afresh. */
  function tooLate(e: unknown, say: (words: string) => void = setPanelError): boolean {
    if (!(e instanceof ApiError) || e.once !== "ended") return false;
    freshRefs();
    say(e.detail);
    return true;
  }
  const payCut = t(
    "Pembayaran tadi terputus, belum pasti masuk. Tekan Bayar, lalu Terima lagi. Tidak akan tercatat dua kali.",
    "The last payment was cut off and may have gone through. Tap Pay, then Charge again. It will not be recorded twice."
  );
  const notCleared =
    doubt === "pay"
      ? t(
          "Belum bisa tanya server. Pembayaran tadi belum pasti masuk, jadi pesanan ini belum dikosongkan. Periksa koneksi, lalu coba lagi.",
          "Could not ask the server. The last payment may have gone through, so this order was not cleared. Check connection, then try again."
        )
      : t(
          "Belum bisa tanya server. Pesanan ini mungkin sudah masuk tadi, jadi belum dikosongkan. Periksa koneksi, lalu coba lagi.",
          "Could not ask the server. This order may have gone through, so it was not cleared. Check connection, then try again."
        );
  type CutOff = Pick<TillDraft, "seen" | "holdRef" | "payRef" | "unsure">;
  /** Ask about the request that got no answer, and end its reference: a copy
   *  that still arrives changes nothing after this (siap-putus-12). Always
   *  before the screen says or does anything that takes that request for over.
   *  Gives the order it made, if any; fails while the server cannot be asked. */
  async function endCut(d: CutOff): Promise<Submission | null> {
    if (d.seen) {
      if (!token) throw new Error("no login");
      await endSaves("PUT", `/pos/open-orders/${d.seen.id}`, token);
      if (d.unsure !== "pay") return null;
    }
    return api<Submission | null>(`/pos/orders/by-ref/${d.unsure === "pay" ? d.payRef : d.holdRef}/end`, { token, method: "POST" });
  }
  /** That reference is over: what is pressed next is a payment or an order of its own. */
  function freshRefs() {
    holdRef.current = newRef();
    payRef.current = newRef();
    firstPaid.current = null;
    setUnsure(null);
    saveDraft();
  }
  /** `catchUp` for the open order on the panel, once nothing can arrive late any more. */
  async function settleCut(why: "pay" | "auto") {
    const { ctx: at } = live.current;
    if (at.kind !== "open" || !unsure.current) return catchUp(why);
    try {
      await endCut({ seen: at.seen, holdRef: holdRef.current, payRef: payRef.current, unsure: unsure.current });
    } catch {
      return "offline";
    }
    const moved = await catchUp(why);
    if (moved === "no") freshRefs();
    return moved;
  }
  /** Did the request that got no answer arrive after all (kasir-5)? "unknown"
   *  while the server cannot be asked, null when it never did, otherwise what
   *  became of it. */
  async function askServer(d: CutOff): Promise<string | null> {
    const giveUp = new Promise<never>((_, no) => window.setTimeout(() => no(new Error("no answer")), 8000));
    const get = <T,>(path: string) => Promise.race([api<T>(path, { token }), giveUp]);
    const paidText = (name: string, total: string) =>
      t(`${name} sudah lunas ${formatRupiah(total)}. Kalau tidak jadi, batalkan dari Riwayat.`, `${name} is already paid, ${formatRupiah(total)}. If it should not be, void it from Transactions.`);
    const goneText = (name: string, back = false) =>
      back ? t(`${name} sudah dibayar, lalu uangnya dikembalikan.`, `${name} was paid and then refunded.`) : t(`${name} sudah dibatalkan.`, `${name} was cancelled.`);
    const openText = (name: string) =>
      t(`${name} sudah masuk tadi, ada di Pesanan aktif. Kalau tidak jadi, batalkan dari situ.`, `${name} did go through and is in Active orders. If it should not be, cancel it there.`);
    try {
      const o = await Promise.race([endCut(d), giveUp]);
      if (d.seen) {
        const now = await get<ActiveOrder>(`/pos/open-orders/${d.seen.id}`);
        const name = orderTitle(d.seen, lang);
        if (now.payment === "paid") return paidText(name, (await get<Receipt>(`/pos/orders/${d.seen.id}/receipt`)).total);
        if (now.payment !== "unpaid") return goneText(name);
        return d.unsure !== "pay" && now.rev !== d.seen.rev ? openText(name) : null;
      }
      if (!o) return null;
      if (o.status === "completed") return paidText(orderLabel(o, lang), o.total);
      return o.status === "open" ? openText(orderTitle(o, lang)) : goneText(orderLabel(o, lang), o.status === "refunded");
    } catch {
      return "unknown";
    }
  }
  /** A new order whose payment got no answer may be paid already: saving or
   *  sending it now would make it twice. */
  function payUnsure(): boolean {
    if (ctx.kind !== "new" || unsure.current !== "pay") return false;
    setPanelError(payCut);
    setView("new");
    return true;
  }

  /** What was put on the panel after `typed`, while an answer was on its way. */
  const typedSince = (typed: CartLine[]) =>
    live.current.cart.flatMap((l) => {
      const old = typed.find((x) => x.uid === l.uid);
      if (!old) return [l];
      return lineKey(old) === lineKey(l) && l.qty > old.qty ? [{ ...l, qty: l.qty - old.qty, discount: 0 }] : [];
    });

  /** After a save: is something on the panel that did not go along? Items typed
   *  while it was on its way, or (`again`) after a first try that did arrive,
   *  because then the server answers with that first version. It stays, unsent. */
  function keepRest(saved: ActiveOrder, typed: CartLine[], again: boolean): boolean {
    const late = typedSince(typed);
    const there = saved.lines.map(toCart).filter((l): l is CartLine => l !== null);
    const first = again && ctx.kind === "new" ? takeOut(typed, lineKey, there.map((l) => ({ key: lineKey(l), qty: l.qty })), newRef) : [];
    const rest = [...first, ...late];
    if (rest.length === 0) return false;
    loadIntoPanel(saved, rest);
    const name = orderTitle(saved, lang);
    tell(
      saved.sent_batches
        ? t(`${name} sudah terkirim. Belum dikirim: ${named(rest)}.`, `${name} was sent. Not sent yet: ${named(rest)}.`)
        : t(`${name} sudah tersimpan. Belum ikut: ${named(rest)}.`, `${name} was saved. Not included yet: ${named(rest)}.`)
    );
    return true;
  }

  /** The way it stands in the books, which may not be what is pressed now: "QRIS Rp 20.000". */
  const bookedAs = (r: Receipt) => r.payments?.map((p) => `${paymentLabel(p, lang)} ${formatRupiah(p.amount)}`).join(" + ") || formatRupiah(r.total);

  /** What the receipt sold of the lines on the panel: those sent before are not on it. */
  const onReceipt = (receipt: Receipt, seen: ActiveOrder | null = ctx.kind === "open" ? ctx.seen : null) => [
    ...soldOn(receipt),
    ...(seen?.lines ?? []).filter((l) => l.sent_batch).map((l) => ({ key: printedKey(l.name, l.size, l.modifiers, l.notes), qty: -Number(l.quantity) })),
  ];

  /** The first tap did arrive, and the order has moved on since: paid or
   *  cancelled on another screen. Never said to be waiting or sent; what was not
   *  on it stays, and the next tap is a new order. */
  async function movedOn(saved: ActiveOrder, typed: CartLine[]): Promise<boolean> {
    const at = already(saved);
    if (!at) return false;
    const now = ctx.kind === "open" ? await api<ActiveOrder>(`/pos/open-orders/${saved.id}`, { token }).catch(() => saved) : saved;
    if (now.payment === "unpaid") return false;
    const name = orderTitle(saved, lang);
    const paid = now.payment === "paid";
    // What was sold, by the receipt. Without it nobody knows what is left: the
    // order stays on the panel and the next tap asks again.
    const rest = paid ? [...takeOut(typed, printed, onReceipt(await api<Receipt>(`/pos/orders/${saved.id}/receipt`, { token })), newRef), ...typedSince(typed)] : live.current.cart;
    const { orderType: type, guestName: guest, tableLabel: table, externalRef: code } = live.current;
    resetOrder();
    if (rest.length) {
      setCart(rest.map((l) => ({ ...l, uid: newRef() })));
      setOrderType(type);
      setGuestName(guest);
      setTableLabel(table);
      setExternalRef(code);
    }
    setPaying(false);
    lookAgain();
    tell(
      paid
        ? t(`${name} sudah masuk pukul ${whenAt(at)} dari ketukan pertama, dan sudah dibayar.`, `${name} went in with the first tap at ${whenAt(at)} and is already paid.`) +
            (rest.length ? ` ${t(`Belum ikut: ${named(rest)}, sekarang jadi pesanan baru.`, `Not included: ${named(rest)}, now a new order.`)}` : "")
        : t(
            `${name} sudah masuk pukul ${whenAt(at)} dari ketukan pertama, lalu dibatalkan. Kalau tetap jadi, tekan sekali lagi: dicatat sebagai pesanan baru.`,
            `${name} went in with the first tap at ${whenAt(at)} and was then cancelled. If it is still wanted, tap once more: it is recorded as a new order.`
          ),
      true
    );
    return true;
  }

  /** The open order on the panel may have changed on the server. Fetch it, take
   *  over what is different, keep what really was not sent, and say so. Nothing
   *  is sent or charged from here. */
  async function catchUp(why: "send" | "hold" | "pay" | "void" | "auto" | "follow", from: Ctx = live.current.ctx): Promise<"no" | "offline" | "changed" | "saved"> {
    if (from.kind !== "open") return "no";
    let now: ActiveOrder;
    let receipt: Receipt | null = null;
    try {
      now = await api<ActiveOrder>(`/pos/open-orders/${from.id}`, { token });
      if (now.payment === "unpaid" && now.rev === from.rev) return "no";
      if (now.payment === "paid") receipt = await api<Receipt>(`/pos/orders/${from.id}/receipt`, { token }).catch(() => null);
    } catch {
      return "offline";
    }
    const at = live.current;
    if (at.ctx.kind !== "open" || at.ctx.id !== from.id) return "changed";
    // Somebody took the till in hand meanwhile, or this till saved: the next list brings it back.
    if (why === "follow" && (!calm.current() || at.ctx.rev !== from.rev)) return "changed";
    const { title, seen } = at.ctx;
    const own = unsure.current !== null;
    const due = dueNow.current;
    if (why === "follow" && payingNow.current && due !== null) setWasDue((was) => was ?? due);
    setUnsure(null);
    setPanelError(null);
    setPayError(null);
    // Paid or cancelled, it moved the drawer and the stock as well (kasir-6).
    if (now.payment !== "unpaid") lookAgain();
    else void loadActive();

    if (now.payment !== "unpaid") {
      // Closed: whatever was not on it lives on as an order of its own.
      const known = new Set(seen.lines.map((l) => l.uid));
      const rest = receipt
        ? takeOut(at.cart, printed, onReceipt(receipt, seen), newRef)
        : at.cart.filter((l) => !known.has(l.uid));
      const what =
        now.payment === "paid"
          ? t(`${title} sudah dibayar${receipt ? ` ${bookedAs(receipt)}` : ""}.`, `${title} is already paid${receipt ? `, ${bookedAs(receipt)}` : ""}.`)
          : t(`${title} sudah dibatalkan.`, `${title} was cancelled.`);
      setPaying(false);
      resetOrder();
      if (rest.length) {
        setCart(rest.map((l) => ({ ...l, uid: newRef() })));
        setOrderType(at.orderType);
        setGuestName(at.guestName);
        setTableLabel(at.tableLabel);
        setExternalRef(at.externalRef);
      }
      tell(rest.length ? `${what} ${t(`Belum ikut: ${named(rest)}, sekarang jadi pesanan baru.`, `Not included: ${named(rest)}, now a new order.`)}` : what, true);
      return "changed";
    }

    const { cart: lines, changes } = mergeOrder({ cart: at.cart, seen, now, toLine: toCart, keyOf: discountedKey, nameOf: lineName, newUid: newRef });
    const pick = (mine: string, old: string | null, fresh: string | null) => (mine.trim() !== (old ?? "").trim() ? mine : fresh ?? "");
    const sent = now.lines.some((l) => l.sent_batch);
    const type = sent ? now.order_type : pick(at.orderType, heldType(seen.order_type), heldType(now.order_type));
    const guest = pick(at.guestName, seen.guest_name, now.guest_name);
    const table = pick(at.tableLabel, seen.table_label, now.table_label);
    const next = showOrder(now, lines, { type, guest, table, code: pick(at.externalRef, seen.external_ref, now.external_ref) });
    const clean = fingerprint(lines, type, guest, table) === next.baseline;
    if (why === "hold" && clean && changes.length === 0) return "saved";
    const fields = fieldsText({ title, seen, now, mine: { table: at.tableLabel, guest: at.guestName }, own, lang });
    const total = now.total !== seen.total ? now.total : null;
    if (why === "follow" && changes.length === 0 && !fields && !total) return "changed"; // nothing to tell
    const tail = why === "follow"
      ? payingNow.current && total
        ? t("Totalnya ikut berubah, cek dulu sebelum menerima uang.", "The total changed too, check it before taking the money.")
        : null
      : why === "pay" || (why === "auto" && payingNow.current)
        ? t("Total dihitung ulang. Cek, lalu tekan Terima lagi.", "Total recalculated. Check it, then tap Charge again.")
        : why === "void"
          ? changes.some((c) => c.kind === "voided")
            ? null
            : t("Pembatalannya belum jadi. Ulangi kalau masih perlu.", "The void did not go through. Repeat it if still needed.")
          : type === "dine_in" && lines.length > 0
            ? t(`Belum dikirim: ${named(lines)}.`, `Not sent yet: ${named(lines)}.`)
            : why === "hold"
              ? t("Cek, lalu tekan Simpan lagi.", "Check it, then tap Save again.")
              : null;
    tell([changesText(next.title, changes, lang, fields, total), tail].filter(Boolean).join(" "));
    if (lines.length === 0 && !sent) setPaying(false);
    pricing.recheck();
    return "changed";
  }
  /** A 409 can mean that the order moved on: then the panel is brought up to date. */
  async function refused(e: unknown, why: "send" | "hold" | "pay" | "void") {
    return e instanceof ApiError && e.status === 409 && !e.openBillId ? catchUp(why) : "no";
  }
  // Connection back after a lost answer: the list shows by itself that it did arrive.
  useEffect(() => {
    if (!active || busy || ctx.kind !== "open" || (unsure.current !== "send" && unsure.current !== "hold")) return;
    if (active.some((o) => o.id === ctx.id && o.payment === "unpaid" && o.rev === ctx.rev)) return;
    void catchUp("auto");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const notClosed = t(
    "Belum bisa tanya server. Pembayaran tadi belum pasti masuk, jadi pesanan ini belum ditutup. Periksa koneksi, lalu coba lagi.",
    "Could not ask the server. The last payment may have gone through, so this order was not closed. Check connection, then try again."
  );
  async function switchTo(o: ActiveOrder) {
    if (ctx.kind === "open" && ctx.id === o.id) {
      setView("new");
      return true;
    }
    if (ctx.kind === "open" && unsure.current === "pay" && !dirty) {
      // Its payment may be in: say so before another order takes the panel.
      const moved = await settleCut("auto");
      if (moved !== "no") {
        if (moved === "offline") setPanelError(notClosed);
        setView("new");
        return false;
      }
    }
    let table = tableLabel;
    if (tableUnsaved) {
      const say = await askMove();
      if (!say) {
        setView("new");
        return false;
      }
      if (say === "stay") setTableLabel((table = sentTable ?? ""));
    }
    if (hasWork && !(await holdCurrent(true, table))) return false;
    loadIntoPanel(o);
    return true;
  }

  // ── Sending a table's order to the Bar/Dapur (bill-3) ────────────────────
  const [conflict, setConflict] = useState<{ billId: string; message: string } | null>(null);
  // A discount that goes out on slips and the table's bill needs a manager's yes
  // there and then (`order`: sent from Pesanan aktif; null: from the panel).
  const [pinAsk, setPinAsk] = useState<{ order: ActiveOrder | null; pin: string; tried: boolean; error: string | null } | null>(null);
  function askPin(e: unknown, order: ActiveOrder | null, pin: string | undefined): boolean {
    if (!(e instanceof ApiError) || e.status !== 403 || !/\bPIN\b/.test(e.detail)) return false;
    setPinAsk({ order, pin: "", tried: false, error: pin ? e.detail : null });
    return true;
  }
  /** What the yes is for: the discounts that are about to go out, by name and amount. */
  function pinFor(order: ActiveOrder | null): string {
    const off = (
      order
        ? (order.lines ?? []).filter((l) => !l.sent_batch).map((l) => ({ name: l.size ? `${l.name} · ${l.size}` : l.name, amount: Number(l.line_discount ?? 0) }))
        : cart.map((l) => ({ name: lineName(l), amount: l.discount }))
    ).filter((l) => l.amount > 0);
    const more = off.length > 3 ? t(`, +${off.length - 2} lagi`, `, +${off.length - 2} more`) : "";
    const named = off.slice(0, more ? 2 : 3).map((l) => `${l.name} ${formatRupiah(l.amount)}`).join(", ");
    return `${t("Diskon", "Discount")} ${named}${more}${off.length > 1 ? ` · Total\u00a0${formatRupiah(off.reduce((s, l) => s + l.amount, 0))}` : ""}`;
  }
  function submitPin() {
    if (!pinAsk || busy || busyId) return;
    if (pinAsk.pin.length < 4) {
      document.getElementById("send-pin")?.focus();
      return setPinAsk({ ...pinAsk, tried: true });
    }
    void (pinAsk.order ? actions.send(pinAsk.order, pinAsk.pin) : sendCurrent(pinAsk.pin));
  }
  /** "Kirim ke dapur/bar": save what is new on the table's bill and send it, in
   *  one request. Slips and the table's nota print; payment waits. */
  async function sendCurrent(pin?: string): Promise<void> {
    if (busy) return;
    if (!tableLabel.trim()) {
      setPanelError(needTable);
      return;
    }
    if (payUnsure()) return;
    const typed = cart;
    const again = begin("send");
    setBusy(true);
    setPanelError(null);
    try {
      const saved =
        ctx.kind === "open"
          ? await api<ActiveOrder>(`/pos/open-orders/${ctx.id}`, {
              token,
              method: "PUT",
              body: { rev: ctx.rev, lines: cartBody(cart), priced_at: pricedAt, order_type: "dine_in", guest_name: guestName, table_label: tableLabel, send: true, ...(pin ? { manager_pin: pin } : {}) },
            })
          : await api<ActiveOrder>("/pos/drafts", {
              token,
              body: {
                lines: cartBody(cart),
                priced_at: pricedAt,
                order_type: "dine_in",
                guest_name: guestName.trim() || null,
                table_label: tableLabel.trim(),
                client_ref: holdRef.current,
                send: true,
                ...(pin ? { manager_pin: pin } : {}),
              },
            });
      setUnsure(null);
      setPinAsk(null);
      nowSaved(saved);
      if (await movedOn(saved, typed)) return;
      void loadActive();
      loadItems();
      void printQueue.load();
      if (keepRest(saved, typed, again)) return;
      const at = already(saved);
      if (at && saved.lines.some((l) => !l.sent_batch)) {
        // It was only held, and this press came after its reference had ended.
        loadIntoPanel(saved);
        return tell(t(`${orderTitle(saved, lang)} sudah tersimpan pukul ${whenAt(at)}, tapi belum dikirim. Tekan Kirim lagi.`, `${orderTitle(saved, lang)} was held at ${whenAt(at)} but not sent yet. Tap Send again.`));
      }
      const n = typed.reduce((s, l) => s + l.qty, 0);
      showToast(
        at
          ? t(
              `${orderTitle(saved, lang)} sudah terkirim pukul ${whenAt(at)} dari ketukan pertama, tidak dikirim dua kali`,
              `${orderTitle(saved, lang)} was sent by the first tap at ${whenAt(at)}, not sent twice`
            )
          : t(
              `${orderTitle(saved, lang)} · ${n} item dikirim ke dapur/bar — nota dicetak`,
              `${orderTitle(saved, lang)} · ${n} ${n === 1 ? "item" : "items"} sent to bar/kitchen — table bill printed`
            )
      );
      resetOrder();
      setDrawer(false);
    } catch (e: unknown) {
      answered(e);
      if (tooLate(e)) return;
      if (askPin(e, null, pin)) return;
      setPinAsk(null);
      const moved = await refused(e, "send");
      if (moved === "changed" || moved === "saved") return;
      if (e instanceof ApiError && e.openBillId) setConflict({ billId: e.openBillId, message: e.detail });
      setPanelError(
        moved === "offline"
          ? offlineText
          : e instanceof ApiError
            ? e.detail
            : t(
                "Koneksi terputus, belum pasti terkirim. Tekan Kirim lagi. Tidak akan terkirim dua kali.",
                "Connection lost, it may not have been sent. Tap Send again. It will not send twice."
              )
      );
      if (e instanceof ApiError && e.status === 409) void loadActive();
    } finally {
      setBusy(false);
    }
  }

  /** The table already has a bill: open it, keeping what was being typed as
   *  new, unsent items on it. */
  async function joinExistingBill() {
    if (!conflict) return;
    try {
      // An earlier press of this order can still arrive: it is ended before its items go on this bill.
      const first = ctx.kind === "new" && unsure.current ? await endCut({ seen: null, holdRef: holdRef.current, payRef: payRef.current, unsure: unsure.current }) : null;
      const bill = await api<ActiveOrder>(`/pos/open-orders/${conflict.billId}`, { token });
      const keep = ctx.kind === "new" && !first ? cart : [];
      setConflict(null);
      holdRef.current = newRef();
      loadIntoPanel(bill, keep);
      if (first) arrived(t(`${orderTitle(first, lang)} sudah masuk tadi, ada di Pesanan aktif.`, `${orderTitle(first, lang)} did go through and is in Active orders.`));
    } catch (e: unknown) {
      setPanelError(sayFailure(e, t("Tagihan meja belum bisa dibuka — coba lagi.", "Could not open table bill — try again.")));
      setConflict(null);
    }
  }

  // ── Taking a sent item off a bill (bill-1: a reason, no PIN) ─────────────
  /** Why a promo is not on the bill any more, in words. */
  const promosGone = (short: PromoShort[]) =>
    short.map((p) => t(`promo ${p.name} butuh belanja ${formatRupiah(p.min_spend)}`, `promo ${p.name} needs ${formatRupiah(p.min_spend)} spent`)).join(", ");
  const [voiding, setVoiding] = useState<{ uid: string; title: string; max: number; qty: number; reason: string; error: string | null } | null>(null);
  const voidReasonRef = useRef<HTMLInputElement>(null);
  async function submitVoid() {
    if (!voiding || ctx.kind !== "open") return;
    if (!voiding.reason.trim()) {
      voidReasonRef.current?.focus();
      return setVoiding({
        ...voiding,
        error: t(
          "Tulis alasannya — dapur/bar menerima slip BATAL dengan alasan ini.",
          "Enter a reason — bar/kitchen gets a VOID slip with this reason."
        ),
      });
    }
    if (dirty)
      return setVoiding({
        ...voiding,
        error: t("Simpan atau kirim perubahan lain dulu, lalu batalkan item ini.", "Save or send other changes first before voiding this item."),
      });
    setBusy(true);
    try {
      const updated = await api<ActiveOrder>(`/pos/open-orders/${ctx.id}/lines/${voiding.uid}/cancel`, {
        token,
        body: { rev: ctx.rev, quantity: voiding.qty, reason: voiding.reason.trim() },
      });
      const had = new Set((ctx.seen.promos_short ?? []).map((p) => p.name));
      const lost = promosGone((updated.promos_short ?? []).filter((p) => !had.has(p.name)));
      showToast(
        t(
          `${voiding.qty}× ${voiding.title} dibatalkan — slip BATAL ke dapur/bar`,
          `${voiding.qty}× ${voiding.title} voided — VOID slip sent to bar/kitchen`
        ) + (lost ? `. ${lost[0].toUpperCase()}${lost.slice(1)}` : "")
      );
      setVoiding(null);
      loadIntoPanel(updated);
      loadItems();
      void loadActive();
      void printQueue.load();
    } catch (e: unknown) {
      const moved = await refused(e, "void");
      if (moved === "changed" || moved === "saved") return setVoiding(null);
      setVoiding({ ...voiding, error: moved === "offline" ? offlineText : sayFailure(e, t("Belum tersimpan — periksa koneksi, lalu coba lagi.", "Not saved — check connection and try again.")) });
      if (e instanceof ApiError && e.status === 409) void loadActive();
    } finally {
      setBusy(false);
    }
  }

  const [discarding, setDiscarding] = useState(false);
  /** Empty the panel. An order whose request got no answer may be on the server,
   *  even paid: then the server is asked first, and what it says is shown
   *  (kasir-5). Nothing is cleared while it cannot be asked. */
  async function closePanelWork(sure = false) {
    if (busy) return;
    if (ctx.kind === "open") {
      if (unsure.current) {
        setBusy(true);
        const moved = await settleCut("auto").finally(() => setBusy(false));
        if (moved === "offline") return setPanelError(unsure.current === "pay" ? notClosed : offlineText);
        if (moved !== "no") return;
      }
      if (dirty) return setDiscarding(true);
      return resetOrder();
    }
    if (cart.length > 1 && !sure) return setDiscarding(true);
    const typed = cart;
    let found: string | null = null;
    const kind = unsure.current;
    if (kind) {
      setBusy(true);
      setPanelError(null);
      found = await askServer({ seen: null, holdRef: holdRef.current, payRef: payRef.current, unsure: kind }).finally(() => setBusy(false));
      if (found === "unknown") return setPanelError(notCleared);
    }
    // The name, the table and the rest go with it: they are not the next guest's.
    const late = typedSince(typed);
    resetOrder();
    setCart(late);
    if (found) arrived(found);
    else if (kind === "pay") showToast(t("Pembayaran tadi tidak masuk. Pesanan dikosongkan.", "The last payment did not go through. Order cleared."));
  }
  /** Something the till thought was unfinished turned out to be done. */
  function arrived(what: string) {
    tell(what, true);
    lookAgain();
  }
  /** An order turned out to be closed: the drawer, the stock and the list that
   *  this till is showing are from before that. */
  function lookAgain() {
    loadItems();
    loadShift();
    void loadActive();
  }

  // ── Customers, points, payment (M7-T4b, M8) ─────────────────────────────
  const [paying, setPaying] = useState(false);
  const payingNow = useRef(paying);
  payingNow.current = paying;
  const payMode = payWay(pay.way, orderType === "pickup");
  const deliveryPhoneRef = useRef<HTMLInputElement>(null);
  const deliveryAddressRef = useRef<HTMLInputElement>(null);
  const [customerMatches, setCustomerMatches] = useState<CustomerLite[]>([]);
  const [customerAttempted, setCustomerAttempted] = useState(false);
  const customerNameRef = useRef<HTMLInputElement>(null);
  const [customerError, setCustomerError] = useState<string | null>(null);
  const [loyalty, setLoyalty] = useState<Loyalty | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  // A refused manager PIN is said at the PIN field, not above the pay button.
  const [pinError, setPinError] = useState<string | null>(null);
  // The amount this sheet showed when the bill changed on another device. Until
  // the new one is seen, a tap meant for the old amount does not charge it.
  const [wasDue, setWasDue] = useState<number | null>(null);
  // Record which payment fields actually blocked Charge. Switching methods
  // must neither clear an outstanding PIN nor flag a newly opened split.
  const [blockedPay, setBlockedPay] = useState<{
    pin: boolean;
    cash: boolean;
    split: boolean;
    deliveryPhone: boolean;
    deliveryAddress: boolean;
  } | null>(null);
  const [flash, setFlash] = useState<(OrderResult & { paper: string }) | null>(null);
  // till-5b: a café that asks first shows the receipt choice instead of the toast.
  const [receiptAsk, setReceiptAsk] = useState<{ id: string; title: string; amount: string; change: number; points: number; slips: "all" | "new" | "before" } | null>(null);
  const [lineDiscountFor, setLineDiscountFor] = useState<string | null>(null);
  const [lineDiscountDraft, setLineDiscountDraft] = useState("");
  const [lineDiscountAttempted, setLineDiscountAttempted] = useState(false);
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");

  const [searchLost, setSearchLost] = useState(false);
  useEffect(() => {
    if (!paying || customer || customerQuery.trim().length < 2) {
      setCustomerMatches([]);
      return;
    }
    let gone = false; // a late answer is not for the next order's search
    const handle = setTimeout(() => {
      api<CustomerLite[]>(`/pos/customers?q=${encodeURIComponent(customerQuery.trim())}`, { token })
        .then((found) => {
          if (gone) return;
          setCustomerMatches(found);
          setSearchLost(false);
        })
        .catch(() => {
          if (gone) return;
          setCustomerMatches([]);
          setSearchLost(true); // not the same as "nobody by that name"
        });
    }, 200);
    return () => {
      gone = true;
      clearTimeout(handle);
    };
  }, [customerQuery, paying, customer, token]);

  async function quickAddCustomer() {
    if (!customerNew) return;
    if (!customerNew.name.trim()) {
      setCustomerAttempted(true);
      customerNameRef.current?.focus();
      return;
    }
    setCustomerError(null);
    try {
      const row = await api<CustomerLite>("/pos/customers", {
        token,
        body: { name: customerNew.name.trim(), phone: customerNew.phone.trim() || null },
      });
      typePay({ customer: row, customerNew: null, customerQuery: "" });
      setCustomerAttempted(false);
    } catch (e: unknown) {
      setCustomerError(sayFailure(e, t("Gagal menyimpan pelanggan.", "Could not save customer.")));
    }
  }

  const count = cart.reduce((n, l) => n + l.qty, 0);
  const anyDiscount = Number(billDiscount || 0) > 0 || cart.some((l) => l.discount > 0) || sentLines.some((l) => Number(l.line_discount ?? 0) > 0 && !l.discount_approved);
  const needsPin = anyDiscount && (pricing.last?.discount_requires_pin ?? true);
  const pointValue = Number(loyalty?.point_value ?? 0);
  const pointsUsable =
    usePoints && loyalty?.is_active && customer && pointValue > 0
      ? Math.min(Math.max(0, customer.points_balance), Math.floor(cartTotal / pointValue))
      : 0;
  const pointsAmount = pointsUsable >= (loyalty?.min_redeem_points ?? 0) ? pointsUsable * pointValue : 0;
  const moneyDue = cartTotal - pointsAmount;
  const dueNow = useRef<number | null>(null);
  dueNow.current = totalKnown ? moneyDue : null;
  const dueMoved = wasDue !== null && wasDue !== moneyDue && totalKnown;
  useEffect(() => {
    if (wasDue !== null && pricing.fresh && wasDue === moneyDue) setWasDue(null);
  }, [wasDue, pricing.fresh, moneyDue]);
  const { cash: cashAmount, qris: qrisAmount, app: appAmount } = payParts(payMode, moneyDue, cashPart);
  const splitValid = payMode !== "split" || !totalKnown || (cashAmount > 0 && cashAmount < moneyDue) || moneyDue === 0;
  const tenderedValue = payMode === "cash" ? Number(tendered || 0) : 0;
  const tenderedShort = payMode === "cash" && totalKnown && tendered !== "" && tenderedValue < cashAmount;
  const pinInvalid = needsPin && managerPin.length < 4;
  const deliveryPhoneInvalid = orderType === "delivery" && !deliveryPhone.trim() && !customer?.phone;
  const deliveryAddressInvalid = orderType === "delivery" && !deliveryAddress.trim();
  const showCashError = Boolean(blockedPay?.cash && tenderedShort);
  const showSplitError = Boolean(blockedPay?.split && !splitValid);
  const showDeliveryPhoneError = Boolean(blockedPay?.deliveryPhone && deliveryPhoneInvalid);
  const showDeliveryAddressError = Boolean(blockedPay?.deliveryAddress && deliveryAddressInvalid);
  const showPayHintError = Boolean(
    (blockedPay?.pin && pinInvalid) ||
      showCashError ||
      showSplitError ||
      showDeliveryPhoneError ||
      showDeliveryAddressError ||
      (blockedPay && quote?.voucher_error && voucherCode.trim())
  );

  const payFill = missingText(
    t("Isi", "Enter"),
    [
      orderType === "pickup" && !externalRef.trim() && t("kode pesanan ojol", "delivery app order code"),
      orderType === "delivery" && !deliveryAddress.trim() && t("alamat pengantaran", "delivery address"),
      orderType === "delivery" && !deliveryPhone.trim() && !customer?.phone && t("nomor HP penerima", "recipient phone"),
      pinInvalid && t("PIN pemilik/manajer untuk diskon", "owner/manager PIN for discount"),
    ],
    lang
  );
  const payMissing =
    (!orderType ? t("Pilih jenis pesanan", "Choose order type") : null) ??
    payFill ??
    (!splitValid ? t("Bagian tunai harus lebih dari 0 dan kurang dari total", "Cash portion must be between 0 and the total") : null) ??
    (tenderedShort ? t("Uang diterima kurang dari total", "Tendered amount is less than total") : null) ??
    (quote?.voucher_error && voucherCode.trim()
      ? t("Kode voucher tidak berlaku — hapus atau ganti kodenya", "Voucher code is invalid — clear or change it")
      : null);

  /** `opened` is an order that was just opened from the list: it is not on the
   *  panel yet when this runs, so it speaks for itself. */
  function openPay(opened?: ActiveOrder, asked = false) {
    const type = opened ? heldType(opened.order_type) : orderType;
    if (!type || (opened ? opened.lines.length === 0 : cart.length === 0 && sentLines.length === 0)) return;
    if (!opened && !asked && tableUnsaved) {
      // Paying saves the bill first, and that would print the move.
      return void askMove().then((say) => {
        if (say === "stay") setTableLabel(sentTable ?? "");
        if (say) openPay(undefined, true);
      });
    }
    if (!opened && ctx.kind === "new" && (unsure.current === "send" || unsure.current === "hold")) return void payAfterSave();
    if (!opened && stockBlocks) return;
    if (!opened && unsure.current === "pay" && (!totalKnown || shortText !== null || cart.some((l) => !itemById.has(l.item.id)))) return void finishCut();
    if (opened ? opened.lines.some((l) => !l.sent_batch && !(l.item_id && itemById.has(l.item_id))) : cart.some((l) => !itemById.has(l.item.id))) {
      setPanelError(t("Ada item yang sudah tidak ada di menu — hapus dulu.", "Some items are no longer on the menu — remove them first."));
      return;
    }
    setPayError(null);
    setPinError(null);
    setBlockedPay(null);
    setWasDue(null);
    setCustomerError(null);
    setCustomerAttempted(false);
    typePay({ managerPin: "" }, opened?.id);
    setDrawer(false);
    setPaying(true);
    pricing.recheck();
  }

  /** This order was sent or saved without an answer, so it may be on the server
   *  already. Finish that first, then pay that same order: paying it as a new
   *  one would put it in the kitchen twice. */
  async function payAfterSave() {
    if (busy) return;
    const typed = cart;
    begin(unsure.current ?? "hold");
    setBusy(true);
    setPanelError(null);
    try {
      const saved = await api<ActiveOrder>("/pos/drafts", {
        token,
        body: {
          lines: cartBody(typed),
          order_type: orderType,
          guest_name: guestName.trim() || null,
          table_label: orderType === "dine_in" ? tableLabel.trim() || null : null,
          client_ref: holdRef.current,
          external_ref: orderType === "pickup" ? externalRef.trim() || null : null,
        },
      });
      nowSaved(saved);
      if (await movedOn(saved, typed)) return;
      void loadActive();
      if (!keepRest(saved, typed, true)) loadIntoPanel(saved);
      openPay(saved);
    } catch (e: unknown) {
      answered(e);
      if (tooLate(e)) return;
      if (e instanceof ApiError && e.openBillId) setConflict({ billId: e.openBillId, message: e.detail });
      setPanelError(sayFailure(e, t("Koneksi terputus — periksa koneksi, lalu coba lagi.", "Connection lost — check connection and try again.")));
    } finally {
      setBusy(false);
    }
  }

  /** The payment before this got no answer, and now this order cannot be charged
   *  as it stands: its voucher is used, its last portion is sold. That can be
   *  the work of that very payment, so ask before asking for anything else. */
  async function finishCut() {
    if (busy) return;
    const say = paying ? setPayError : setPanelError;
    setBusy(true);
    say(null);
    try {
      if (ctx.kind === "open") {
        const moved = await settleCut("pay");
        if (moved === "offline") return say(notClosed);
        if (moved !== "no") return;
      } else {
        const o = await endCut({ seen: null, holdRef: holdRef.current, payRef: payRef.current, unsure: "pay" });
        if (o) {
          const receipt = o.status === "completed" ? await api<Receipt>(`/pos/orders/${o.id}/receipt`, { token }) : null;
          const rest = receipt ? takeOut(cart, printed, soldOn(receipt), newRef) : [];
          const name = orderLabel(o, lang);
          setPaying(false);
          resetOrder();
          if (rest.length) {
            setCart(rest);
            setOrderType(orderType);
            setGuestName(guestName);
            setTableLabel(tableLabel);
            setExternalRef(externalRef);
          }
          arrived(
            !receipt
              ? o.status === "refunded"
                ? t(`${name} sudah dibayar, lalu uangnya dikembalikan.`, `${name} was paid and then refunded.`)
                : t(`${name} sudah dibatalkan.`, `${name} was cancelled.`)
              : t(
                  `${name} sudah lunas ${bookedAs(receipt)} dari ketukan pertama. ${rest.length ? `Belum dibayar: ${named(rest)}.` : "Struknya ada di Riwayat."}`,
                  `${name} was paid by the first tap, ${bookedAs(receipt)}. ${rest.length ? `Not paid yet: ${named(rest)}.` : "Its receipt is in Transactions."}`
                )
          );
          return;
        }
      }
      freshRefs();
      pricing.recheck();
      say(t("Pembayaran tadi tidak masuk. Cek pesanannya, lalu tekan Terima lagi.", "The last payment did not go through. Check the order, then tap Charge again."));
    } catch {
      say(ctx.kind === "open" ? notClosed : notCleared);
    } finally {
      setBusy(false);
    }
  }

  const seenDue = useRef(0);
  async function confirmPay() {
    if ((cart.length === 0 && sentLines.length === 0) || busy) return;
    if (unsure.current === "pay" && (!totalKnown || payMissing || shortText !== null)) return finishCut();
    if (!pricing.fresh) {
      // The order or a discount changed a moment ago: never charge the old figure.
      pricing.recheck();
      return;
    }
    if (shortText !== null) return;
    if (dueMoved) {
      seenDue.current = Date.now();
      setWasDue(null);
      return tell(
        t(
          `Totalnya berubah: tadi ${formatRupiah(wasDue)}, sekarang ${formatRupiah(moneyDue)}. Kalau sudah cocok, tekan Terima sekali lagi.`,
          `The total changed: it was ${formatRupiah(wasDue)}, now ${formatRupiah(moneyDue)}. If that is right, tap Charge once more.`
        )
      );
    }
    if (Date.now() - seenDue.current < SETTLE_MS) return; // the second half of that same tap
    if (payMissing) {
      setBlockedPay({
        pin: pinInvalid,
        cash: tenderedShort,
        split: !splitValid,
        deliveryPhone: deliveryPhoneInvalid,
        deliveryAddress: deliveryAddressInvalid,
      });
      if (orderType === "delivery" && !deliveryPhone.trim() && !customer?.phone) {
        deliveryPhoneRef.current?.focus();
      } else if (orderType === "delivery" && !deliveryAddress.trim()) {
        deliveryAddressRef.current?.focus();
      } else if (pinInvalid) {
        managerPinRef.current?.focus();
      } else if (!splitValid) {
        document.getElementById("cash-part")?.focus();
      } else if (tenderedShort) {
        document.getElementById("tendered")?.focus();
      }
      return;
    }
    if (orderType === "delivery" && !deliveryAddress.trim()) return setPayError(t("Pesanan antar perlu alamat pengantaran.", "Delivery orders require an address."));
    if (orderType === "delivery" && !deliveryPhone.trim() && !customer?.phone) return setPayError(t("Pesanan antar perlu nomor HP penerima.", "Delivery orders require a recipient phone."));
    if (needsPin && managerPin.length < 4)
      return setPayError(t("Diskon perlu PIN manajer — minta pemilik atau manajer memasukkan PIN-nya.", "Discounts require an owner or manager PIN."));
    setBusy(true);
    setPayError(null);
    setPinError(null);
    const payments = [
      ...(pointsAmount > 0 ? [{ method: "points", amount: pointsAmount }] : []),
      ...(cashAmount > 0
        ? [{ method: "cash", amount: cashAmount, ...(payMode === "cash" && tenderedValue > cashAmount ? { tendered: tenderedValue } : {}) }]
        : []),
      ...(qrisAmount > 0 ? [{ method: "qris", amount: qrisAmount }] : []),
      // Owed by the app, not in the drawer: the ledger books it as a receivable.
      ...(appAmount > 0 ? [{ method: "other", amount: appAmount, reference: "ojol" }] : []),
    ];
    let again = false;
    try {
      let res: OrderResult;
      if (ctx.kind === "open") {
        let rev = ctx.rev;
        if (dirty) {
          begin("hold");
          const saved = await api<ActiveOrder>(`/pos/open-orders/${ctx.id}`, {
            token,
            method: "PUT",
            body: { rev, lines: cartBody(cart), priced_at: pricedAt, order_type: orderType, guest_name: guestName, table_label: tableLabel, external_ref: orderType === "pickup" ? externalRef : "" },
          });
          setUnsure(earlier.current);
          rev = saved.rev;
          setCtx({ ...ctx, rev, baseline: fingerprint(cart, orderType, guestName, tableLabel), seen: saved });
        }
        begin("pay");
        res = await api<OrderResult>(`/pos/tickets/${ctx.id}/settle`, {
          token,
          body: {
            payments,
            priced_at: pricedAt,
            rev,
            client_ref: payRef.current,
            bill_discount: Number(billDiscount || 0),
            manager_pin: needsPin ? managerPin || null : null,
            customer_id: customer?.id ?? null,
            voucher_code: quote?.voucher_code ?? null,
          },
        });
      } else {
        again = begin("pay");
        if (!again) firstPaid.current = cartSig(cart);
        saveDraft();
        res = await api<OrderResult>("/pos/orders", {
          token,
          body: {
            lines: cart.map((l) => ({ ...lineBody(l), line_discount: l.discount })),
            payments,
            priced_at: pricedAt,
            order_type: orderType,
            table_label: orderType === "dine_in" ? tableLabel.trim() || null : null,
            delivery_address: orderType === "delivery" ? deliveryAddress.trim() || null : null,
            guest_name: guestName.trim() || null,
            guest_phone: orderType === "delivery" ? deliveryPhone.trim() || null : null,
            bill_discount: Number(billDiscount || 0),
            manager_pin: needsPin ? managerPin || null : null,
            customer_id: customer?.id ?? null,
            voucher_code: quote?.voucher_code ?? null,
            client_ref: payRef.current,
            external_ref: orderType === "pickup" ? externalRef.trim() || null : null,
          },
        });
      }
      // An earlier tap that did arrive is what the books hold, whatever is
      // pressed now. Paid another way than booked: the cashier has to know.
      const at = already(res);
      const how = (p: { method: string; amount: string | number; reference?: string | null }) => `${paymentLabel(p, lang)} ${formatRupiah(p.amount)}`;
      const ways = (list: { method: string; reference?: string | null }[]) => list.map((p) => `${p.method}:${p.reference ?? ""}`).sort().join();
      const otherWay = at !== null && ways(res.payments) !== ways(payments);
      const booked = res.payments.map(how).join(" + ");
      const first = `${t("Pesanan", "Order")} ${res.order_no}${res.batch_no ? ` · ${t("Tambahan", "Add-on")} ${res.batch_no}` : ""}`;
      const tellPaid = (rest: string) =>
        tell(
          (otherWay
            ? t(
                `${first} sudah lunas dari ketukan pertama pukul ${whenAt(at!)}, dan dicatat ${booked}, bukan ${payments.map(how).join(" + ")}. Kalau catatannya salah: buka Riwayat, batalkan pesanan ini, lalu catat lagi.`,
                `${first} was paid by the first tap at ${whenAt(at!)} and is booked as ${booked}, not ${payments.map(how).join(" + ")}. If that is wrong: open Transactions, void this order, then record it again.`
              )
            : t(`${first} sudah lunas ${formatRupiah(res.total)} dari ketukan pertama${at ? ` pukul ${whenAt(at)}` : ""}.`, `${first} was paid by the first tap${at ? ` at ${whenAt(at)}` : ""}, ${formatRupiah(res.total)}.`)) + rest,
          true
        );
      // The change for the money in the cashier's hand now, not at the first tap.
      const change =
        at !== null && !otherWay
          ? payMode === "cash" ? Math.max(0, tenderedValue - cashAmount) : 0
          : res.payments.reduce((n, p) => n + (p.tendered && Number(p.tendered) > Number(p.amount) ? Number(p.tendered) - Number(p.amount) : 0), 0);
      // An earlier tap that did arrive answers for the order as it was then.
      // Whatever was added after it is not paid yet, and stays.
      const unpaid =
        again && (pieces(res.lines) < count || (firstPaid.current !== null && firstPaid.current !== cartSig(cart)))
          ? takeOut(
              cart,
              (l) => soldKey(l.item.id, l.item.variants.length > 1 ? l.variant?.id ?? null : null, l.modifiers.map((m) => m.name)),
              res.lines.map((l) => ({
                key: soldKey(l.item_id, (itemById.get(l.item_id)?.variants.length ?? 0) > 1 ? l.variant_id : null, l.modifiers.map((m) => m.name)),
                qty: Number(l.quantity),
              })),
              newRef
            )
          : [];
      if (otherWay) {
        // First the money, then the paper: the receipt would say the wrong thing.
      } else if (config?.receipt_mode === "ask") {
        setReceiptAsk({
          id: res.id,
          title: isEn
            ? `Order ${res.order_no}${res.batch_no ? ` · Add-on ${res.batch_no}` : ""}`
            : `Pesanan ${res.order_no}${res.batch_no ? ` · Tambahan ${res.batch_no}` : ""}`,
          amount: res.total,
          change,
          points: res.payments.reduce((n, p) => n + (p.method === "points" ? Number(p.amount) : 0), 0),
          slips: !sentLines.length ? "all" : cart.length ? "new" : "before",
        });
      } else {
        // A table's bill that was sent already has its slips; only the receipt is new.
        setFlash({
          ...res,
          paper: !sentLines.length
            ? t("struk & slip masuk antrean cetak", "receipt & slips queued to print")
            : cart.length
              ? t("slip item baru & struk masuk antrean cetak", "new item slips & receipt queued")
              : t("struk masuk antrean cetak", "receipt queued to print"),
        });
        window.setTimeout(() => setFlash((f) => (f?.id === res.id ? null : f)), 6000);
      }
      setPaying(false);
      setBlockedPay(null);
      typePay(NOTHING_TYPED); // paid: its PIN and customer are not kept
      resetOrder();
      if (unpaid.length) {
        setCart(unpaid);
        setOrderType(orderType);
        setGuestName(guestName);
        setTableLabel(tableLabel);
        setExternalRef(externalRef);
      }
      if (at !== null || unpaid.length) tellPaid(unpaid.length ? ` ${t(`Belum dibayar: ${named(unpaid)}.`, `Not paid yet: ${named(unpaid)}.`)}` : "");
      const missed = (res.bonus_out ?? []).filter((b) => !(quote?.bonus_out ?? []).some((q) => q.name === b.name));
      if (missed.length && at === null && !unpaid.length) {
        const names = (and: string) => missed.map((b) => b.name).join(and);
        tell(
          t(
            `Pesanan ${res.order_no}: ${names(" dan ")} gratis baru saja habis, jadi tidak ikut. Tawarkan yang lain.`,
            `Order ${res.order_no}: the free ${names(" and ")} just sold out, so it is not on it. Offer something else.`
          )
        );
      }
      loadItems();
      loadShift();
      void loadActive();
    } catch (e: unknown) {
      // The payment reference is kept: tapping "Terima" again after a dropped
      // connection replays this same payment instead of charging twice.
      answered(e);
      if (tooLate(e, setPayError)) return;
      const moved = await refused(e, "pay");
      if (moved === "changed" || moved === "saved") return;
      if (e instanceof ApiError && e.once === "undone") {
        // Paid by the first tap and undone since. The next tap is a new sale.
        payRef.current = newRef();
        firstPaid.current = null;
        setUnsure(null);
        saveDraft();
        lookAgain();
        return setPayError(`${e.detail} ${t("Tekan Terima lagi untuk itu. Kalau tidak jadi, kosongkan pesanannya.", "Tap Charge again for that. If not, clear the order.")}`);
      }
      const refusedPin = needsPin && e instanceof ApiError && /\bPIN\b/.test(e.detail);
      if (refusedPin) setPinError(e.detail);
      else setPayError(
        moved === "offline"
          ? offlineText
          : e instanceof ApiError
            ? e.detail
            : t(
                "Koneksi terputus — tekan Terima lagi. Pembayaran tidak akan tercatat dua kali.",
                "Connection lost — tap Charge again. Payment will not be charged twice."
              )
      );
      if (e instanceof ApiError && e.status === 409) void loadActive();
      // Refused: the price may have moved on the server, so look again.
      if (e instanceof ApiError) pricing.recheck();
      if (e instanceof ApiError && /^(Shift belum dibuka|Shift is not open)/i.test(e.detail)) {
        setPaying(false);
        loadShift();
      }
    } finally {
      setBusy(false);
    }
  }



  // ── Active-order actions ─────────────────────────────────────────────────
  const actions: ActiveActions = {
    pay: async (o) => {
      if (await switchTo(o)) openPay(ctx.kind === "open" && ctx.id === o.id ? undefined : o);
    },
    resume: (o) => void switchTo(o),
    cancel: async (o, reason) => {
      setBusyId(o.id);
      try {
        await api(`/pos/tickets/${o.id}/cancel`, { token, body: { reason: reason || null } });
        if (ctx.kind === "open" && ctx.id === o.id) resetOrder();
        showToast(
          t(
            `${orderLabel(o, lang)} dibatalkan${o.sent_batches ? " — slip BATAL ke dapur/bar" : ""}`,
            `${orderLabel(o, lang)} cancelled${o.sent_batches ? " — VOID slip sent to bar/kitchen" : ""}`
          )
        );
        await loadActive();
        return null;
      } catch (e: unknown) {
        if (e instanceof ApiError && e.status === 409) lookAgain(); // paid already, maybe from here
        await loadActive();
        return sayFailure(e, t("Gagal membatalkan — coba lagi.", "Could not cancel — try again."));
      } finally {
        setBusyId(null);
      }
    },
    reprice: async (o) => {
      setBusyId(o.id);
      try {
        const updated = await api<ActiveOrder>(`/pos/open-orders/${o.id}/reprice`, { token, body: { rev: o.rev } });
        showToast(
          t(
            `${orderLabel(o, lang)} diperbarui ke harga sekarang · ${formatRupiah(updated.total)}`,
            `${orderLabel(o, lang)} updated to current prices · ${formatRupiah(updated.total)}`
          )
        );
        // With something unsaved on it, the list brings the new prices to the panel.
        if (ctx.kind === "open" && ctx.id === o.id && !dirty) loadIntoPanel(updated);
        await loadActive();
      } catch (e: unknown) {
        if (e instanceof ApiError && e.status === 409) lookAgain();
        showToast(sayFailure(e, t("Gagal memperbarui harga — coba lagi.", "Could not update prices — try again.")), true);
        await loadActive();
      } finally {
        setBusyId(null);
      }
    },
    send: async (o, pin) => {
      if (ctx.kind === "open" && ctx.id === o.id && dirty) {
        // The panel holds newer edits of this bill: send from there.
        setView("new");
        return;
      }
      setBusyId(o.id);
      try {
        const sent = await api<ActiveOrder>(`/pos/open-orders/${o.id}/send`, { token, body: { rev: o.rev, ...(pin ? { manager_pin: pin } : {}) } });
        setPinAsk(null);
        showToast(
          t(
            `${orderTitle(sent, lang)} · dikirim ke dapur/bar — nota dicetak`,
            `${orderTitle(sent, lang)} · sent to bar/kitchen — table bill printed`
          )
        );
        if (ctx.kind === "open" && ctx.id === o.id) loadIntoPanel(sent);
        void printQueue.load();
      } catch (e: unknown) {
        if (askPin(e, o, pin)) return;
        setPinAsk(null);
        if (e instanceof ApiError && e.status === 409) lookAgain();
        showToast(sayFailure(e, t("Belum terkirim — coba lagi.", "Not sent — try again.")), true);
      } finally {
        setBusyId(null);
        await loadActive();
      }
    },
  };

  // ── Shift and cash (M7) ──────────────────────────────────────────────────
  const [shift, setShift] = useState<Shift | null | undefined>(undefined);
  useStayAwake(!!shift);
  const [shiftSheet, setShiftSheet] = useState<"open" | "close" | null>(null);
  const [shiftAmount, setShiftAmount] = useState("");
  const [shiftNote, setShiftNote] = useState("");
  const [shiftResult, setShiftResult] = useState<Shift | null>(null);
  const [shiftError, setShiftError] = useState<string | null>(null);
  const [shiftAttempted, setShiftAttempted] = useState(false);
  const [showCounter, setShowCounter] = useState(false);
  // Opened, the notes sit below the fold: bring them up under the finger's button.
  const counterRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!showCounter) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    counterRef.current?.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
  }, [showCounter]);
  const [noteCounts, setNoteCounts] = useState<Record<number, number>>({});
  // What was counted at closing is not the float of the next shift, nor is its red
  // message; and a float whose save lost its answer is not what is counted at closing.
  const typedFor = useRef("");
  useEffect(() => {
    if (shiftSheet || shift !== null) return;
    typedFor.current = "";
    setShiftAmount("");
    setShiftNote("");
    setShiftError(null);
    setShiftAttempted(false);
  }, [shiftSheet, shift]);
  function updateNoteCount(denom: number, nextCount: number) {
    const safe = Math.max(0, Math.min(9999, Math.floor(nextCount || 0)));
    setNoteCounts((prev) => {
      const updated = { ...prev, [denom]: safe };
      const sum = IDR_NOTES.reduce((acc, d) => acc + d.value * (updated[d.value] ?? 0), 0);
      setShiftAmount(sum > 0 ? String(sum) : "0");
      setShiftAttempted(false);
      return updated;
    });
  }
  const [missed, setMissed] = useState(false); // something this till needs did not come
  const loadShift = useCallback(() => {
    // No answer says nothing about the shift: what is known stays, and it is asked again.
    api<Shift | null>("/pos/shift", { token }).then(setShift).catch(() => setMissed(true));
  }, [token]);
  useEffect(loadShift, [loadShift]);
  // Closing names the shift that was counted, also when it turned out to be closed already.
  const counted = useRef<string | undefined>(undefined);
  if (shift) counted.current = shift.id;
  // till-4 (decision 2): a café that requires it does not sell before the
  // cashier has counted the opening cash. The server refuses it too.
  const [config, setConfig] = useState<PosConfig | null>(null);
  const [configDone, setConfigDone] = useState(false);
  const loadConfig = useCallback(() => {
    api<Loyalty>("/pos/loyalty", { token }).then(setLoyalty).catch(() => setMissed(true));
    api<PosConfig>("/pos/config", { token })
      .then((cfg) => {
        setConfig(cfg);
        syncLang(cfg.language_preference);
        setCafeClock(cfg);
      })
      .catch(() => setMissed(true))
      .finally(() => setConfigDone(true));
  }, [token, syncLang]);
  useEffect(loadConfig, [loadConfig]);
  useTryAgain(missed || (items === null && itemsError !== null), () => {
    setMissed(false);
    if (items === null) loadItems();
    loadShift();
    loadConfig();
  });
  // The closing sheet stays until its message is read: the shift may turn out to be closed while it is open.
  const shiftGate = !!config?.require_shift && shift === null && !shiftResult && shiftSheet !== "close";

  // ── A shift that was forgotten on another day ───────────────────────────
  // Asked at sign-in, and on a till that nobody locked once it has been left
  // alone for a while. "Lanjut" is kept for the rest of that business day. With
  // an order on the screen the question waits until that is done (`asksOldShift`).
  const [askOldShift, setAskOldShift] = useState(false);
  const isOldShift = (s: Shift | null | undefined): s is Shift => !!s && isEarlierDay(s.opened_at, config?.day_start_hour);
  const openedAt = (s: Shift) => `${weekdayLabel(new Date(s.opened_at), undefined, lang)}, ${clockTime(s.opened_at, lang)}`;
  const openedText = (s: Shift) => t(`dibuka ${openedAt(s)}`, `opened ${openedAt(s)}`);
  const askedOldShift = useRef<string | null>(null); // since this sign-in; null: not looked at yet
  const lookAtShift = useRef(() => {});
  lookAtShift.current = () => {
    if (!config || shift === undefined) return;
    const signedIn = askedOldShift.current === null;
    if (signedIn) askedOldShift.current = "";
    if (!isOldShift(shift)) return;
    const thisDay = `${shift.id} ${cafeBusinessDay()}`;
    const alone = Date.now() - lastTouch.current > 10 * 60_000;
    if (askedOldShift.current === thisDay || !(signedIn || alone) || goesOn(storedGoOn(), shift.id, cafeBusinessDay())) return;
    askedOldShift.current = thisDay;
    setAskOldShift(true);
  };
  useEffect(() => lookAtShift.current(), [shift, config]);
  useEffect(() => {
    const id = window.setInterval(() => lookAtShift.current(), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // ── The order being typed survives a reload and the PIN (kasir-4) ────────
  const door = pairingToken.slice(-12);
  const [kept, setKept] = useState<TillDraft | null>(() => readDraft(door));
  // Somebody else, or another shift: ask first.
  const [askKept, setAskKept] = useState(false);
  const shiftId = shift?.id ?? null;
  function saveDraft() {
    if (kept) return;
    const at = live.current;
    const open = at.ctx.kind === "open" ? at.ctx : null;
    // A bill whose payment got no answer, or was half typed, is unfinished too, also with nothing new on it.
    const half = keepPay(at.pay);
    const cut = open !== null && (unsure.current === "pay" || half !== null);
    if (!cut && (at.cart.length === 0 || (open && fingerprint(at.cart, at.orderType, at.guestName, at.tableLabel) === open.baseline))) return writeDraft(null);
    writeDraft({
      v: 1,
      door,
      staffId,
      staffName,
      shiftId,
      at: new Date().toISOString(),
      cart: at.cart.map((l) => ({
        uid: l.uid,
        item_id: l.item.id,
        name: lineName(l),
        variant_id: l.variant?.id ?? null,
        modifier_ids: l.modifiers.map((m) => m.id),
        qty: l.qty,
        discount: l.discount,
        notes: l.notes,
        guest: l.guest ?? null,
      })),
      orderType: at.orderType,
      guestName: at.guestName,
      tableLabel: at.tableLabel,
      externalRef: at.externalRef,
      billDiscount: at.pay.billDiscount,
      voucherCode: at.pay.voucherCode,
      pay: half ?? undefined,
      seen: open?.seen ?? null,
      holdRef: holdRef.current,
      payRef: payRef.current,
      unsure: unsure.current,
      firstPaid: firstPaid.current,
    });
  }
  useEffect(() => {
    if (!kept && ctx.kind === "new" && cart.length === 0 && !unsure.current) {
      // An emptied order is over: the next one is a submission of its own.
      holdRef.current = newRef();
      payRef.current = newRef();
      if (pay !== NOTHING_TYPED) setNewOrder(newRef());
    }
    saveDraft();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kept, cart, ctx, orderType, guestName, tableLabel, externalRef, pay, shiftId, doubt]);

  // An open order may have moved on while this till was away: look once it is back on the panel.
  const [resumed, setResumed] = useState(false);
  useEffect(() => {
    if (!resumed) return;
    setResumed(false);
    void catchUp("auto");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumed]);

  /** The member of an order that came back after a reload, unless somebody was picked meanwhile. */
  async function findAgain(id: string, order: string) {
    const back = await api<CustomerLite[]>(`/pos/customers?id=${id}`, { token })
      .then((found) => found.find((c) => c.id === id)) // a server from before `id` sends others
      .catch(() => undefined);
    if (back) setByOrder((all) => (payOf(all, order).customer ? all : typeFor(all, order, { customer: back })));
    else showToast(t("Pelanggan pesanan ini belum bisa dimuat. Pilih lagi saat bayar.", "Could not load this order's customer. Pick them again when paying."), true);
  }

  function restoreKept(d: TillDraft) {
    const missing: string[] = [];
    const lines = d.cart.flatMap((l) => {
      const line = toCart({ uid: l.uid, item_id: l.item_id, variant_id: l.variant_id, modifier_ids: l.modifier_ids, quantity: String(l.qty), notes: l.notes, from_guest: false, guest_name: null });
      if (!line) missing.push(l.name);
      return line ? [{ ...line, discount: l.discount, guest: l.guest }] : [];
    });
    setKept(null);
    setAskKept(false);
    if (d.seen) {
      showOrder(d.seen, lines, { type: d.orderType, guest: d.guestName, table: d.tableLabel, code: d.externalRef });
      setResumed(true);
    } else {
      setCart(lines);
      setOrderType(d.orderType);
      setGuestName(d.guestName);
      setTableLabel(d.tableLabel);
      setExternalRef(d.externalRef);
    }
    const order = d.seen?.id ?? newOrder;
    const { customerId, ...money } = d.pay ?? { customerId: null };
    typePay({ ...money, billDiscount: d.billDiscount, voucherCode: d.voucherCode }, order);
    if (customerId) void findAgain(customerId, order);
    holdRef.current = d.holdRef;
    payRef.current = d.payRef;
    setUnsure(d.unsure);
    firstPaid.current = d.firstPaid ?? null;
    setPanelError(offMenuText(missing));
    // A payment that was cut off is said for as long as it is open: `payCut`.
    if (!d.seen && d.unsure && d.unsure !== "pay")
      tell(
        d.unsure === "send"
          ? t("Kiriman pesanan ini tadi terputus. Tekan Kirim lagi. Tidak akan terkirim dua kali.", "Sending this order was cut off. Tap Send again. It will not send twice.")
          : t("Pesanan ini tadi belum pasti tersimpan. Tekan Simpan lagi. Tidak akan tersimpan dua kali.", "This order may not have been saved. Tap Hold again. It will not be saved twice."),
        true
      );
    showToast(t("Pesanan yang tadi belum selesai sudah dikembalikan", "Your unfinished order is back"));
  }
  useEffect(() => {
    if (!kept || askKept || !items || shift === undefined) return;
    // No shift yet: wait for the till's own "Buka shift dulu" to be answered.
    if (shift === null && (!configDone || config?.require_shift)) return;
    if (kept.staffId === staffId && kept.shiftId === shiftId) restoreKept(kept);
    else if (!kept.cart.length && !kept.unsure) setKept(null); // only a payment somebody else was typing; the bill is on the server
    else setAskKept(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kept, askKept, items, shift, config, configDone]);

  /** "Buang": the same question first as for emptying the panel. */
  const [keptError, setKeptError] = useState<string | null>(null);
  async function dropKept(d: TillDraft) {
    if (busy) return;
    let found: string | null = null;
    if (d.unsure) {
      setBusy(true);
      setKeptError(null);
      found = await askServer(d).finally(() => setBusy(false));
      if (found === "unknown")
        return setKeptError(
          d.unsure === "pay"
            ? t("Belum bisa tanya server, jadi belum dibuang. Pembayarannya belum pasti masuk. Periksa koneksi, lalu coba lagi.", "Could not ask the server, so it was not discarded. The payment may have gone through. Check connection, then try again.")
            : t("Belum bisa tanya server, jadi belum dibuang. Pesanannya mungkin sudah masuk. Periksa koneksi, lalu coba lagi.", "Could not ask the server, so it was not discarded. The order may have gone through. Check connection, then try again.")
        );
    }
    writeDraft(null);
    setAskKept(false);
    setKept(null);
    if (found) arrived(found);
    else if (d.unsure === "pay") showToast(t("Pembayaran tadi tidak masuk. Pesanan dibuang.", "The last payment did not go through. Order discarded."));
  }

  async function openShiftNow() {
    if (busy) return;
    if (shiftAmount === "") {
      setShiftAttempted(true);
      document.getElementById("shift-gate-amount")?.focus();
      return;
    }
    setBusy(true);
    setShiftError(null);
    try {
      setShift(await api<Shift>("/pos/shift/open", { token, body: { opening_float: Number(shiftAmount) } }));
      setShiftAmount("");
      setShiftAttempted(false);
    } catch (e: unknown) {
      setShiftError(sayFailure(e, t("Gagal membuka shift — coba lagi.", "Could not open shift — try again.")));
      if (e instanceof ApiError && e.status === 409) loadShift(); // opened on another till meanwhile
    } finally {
      setBusy(false);
    }
  }

  function pickFloat(v: number) {
    setShiftAmount(String(v));
    setShiftAttempted(false);
  }
  const shiftMissing =
    shiftAmount === ""
      ? shiftSheet === "open"
        ? t("Isi modal awal — tulis 0 kalau laci kosong", "Enter opening float — type 0 if drawer is empty")
        : t("Isi uang yang dihitung di laci", "Enter the cash counted in the drawer")
      : null;
  const shiftForm = useOpening();
  async function submitShift() {
    if (shiftMissing) {
      setShiftAttempted(true);
      document.getElementById("shift-amount")?.focus();
      return;
    }
    const amount = Number(shiftAmount || 0);
    if (!Number.isFinite(amount) || amount < 0) return setShiftError(t("Masukkan angka yang benar.", "Enter a valid number."));
    const still = shiftForm.press();
    setBusy(true);
    setShiftError(null);
    try {
      if (shiftSheet === "open") {
        setShift(await api<Shift>("/pos/shift/open", { token, body: { opening_float: amount } }));
      } else {
        const res = await api<Shift>("/pos/shift/close", { token, body: { counted_cash: amount, notes: shiftNote.trim() || null, shift_id: counted.current } });
        setShift(null);
        setShiftResult(res);
      }
      if (!still()) return;
      setShiftSheet(null);
      setShiftAmount("");
      setShiftNote("");
      setShiftAttempted(false);
      setShowCounter(false);
      setNoteCounts({});
    } catch (e: unknown) {
      if (still()) setShiftError(sayFailure(e, t("Gagal menyimpan — coba lagi.", "Could not save — try again.")));
    } finally {
      setBusy(false);
    }
  }

  const [cashSheet, setCashSheet] = useState(false);
  const [cashKind, setCashKind] = useState<CashKind>("petty_cash");
  const [cashInput, setCashInput] = useState("");
  const [cashReason, setCashReason] = useState("");
  const [cashCategory, setCashCategory] = useState("operasional");
  const [cashSupplier, setCashSupplier] = useState("");
  const [suppliers, setSuppliers] = useState<SupplierLite[]>([]);
  const [cashError, setCashError] = useState<string | null>(null);
  const [cashAttempted, setCashAttempted] = useState(false);
  const cashReasonRef = useRef<HTMLInputElement>(null);
  const cashForm = useOpening();
  function openCashSheet() {
    cashForm.opened();
    setCashError(null);
    setCashAttempted(false);
    setCashSheet(true);
    if (suppliers.length === 0) api<SupplierLite[]>("/pos/suppliers", { token }).then(setSuppliers).catch(() => setSuppliers([]));
  }
  const cashFill = missingText(t("Isi", "Enter"), [!(Number(cashInput || 0) > 0) && t("jumlah", "amount"), !cashReason.trim() && t("alasan", "reason")], lang);
  const cashNoSupplier = cashKind === "supplier_payment" && !cashSupplier;
  const cashMissing =
    cashFill && cashNoSupplier
      ? t(`${cashFill}, lalu pilih supplier`, `${cashFill}, then pick a supplier`)
      : cashFill ?? (cashNoSupplier ? t("Pilih supplier yang dibayar", "Select the supplier being paid") : null);
  async function submitCash() {
    if (cashMissing) {
      setCashAttempted(true);
      if (!(Number(cashInput || 0) > 0)) document.getElementById("cash-amount")?.focus();
      else if (!cashReason.trim()) cashReasonRef.current?.focus();
      return;
    }
    const amount = Number(cashInput || 0);
    if (!Number.isFinite(amount) || amount <= 0) return setCashError(t("Masukkan jumlah lebih dari nol.", "Enter an amount greater than zero."));
    if (!cashReason.trim()) return setCashError(t("Tulis alasannya.", "Enter a reason."));
    const still = cashForm.press();
    setBusy(true);
    setCashError(null);
    try {
      const saved = await api("/pos/cash", {
        token,
        body: {
          kind: cashKind,
          amount,
          reason: cashReason.trim(),
          category: cashKind === "petty_cash" ? cashCategory : null,
          supplier_id: cashKind === "supplier_payment" ? cashSupplier || null : null,
        },
      });
      if (still()) {
        setCashSheet(false);
        setCashInput("");
        setCashReason("");
      }
      const kindWord =
        cashKind === "cash_in"
          ? t("Kas masuk", "Cash in")
          : cashKind === "bank_drop"
            ? t("Setor bank", "Bank drop")
            : cashKind === "supplier_payment"
              ? t("Bayar supplier", "Supplier payment")
              : t("Kas keluar", "Petty cash");
      // Stored by an earlier press: SavedEarlier says that, with the time.
      if (!already(saved)) showToast(`${kindWord} ${formatRupiah(amount)} ${t("dicatat", "recorded")}`);
      loadShift();
    } catch (e: unknown) {
      if (still()) setCashError(sayFailure(e, t("Gagal menyimpan — coba lagi.", "Could not save — try again.")));
    } finally {
      setBusy(false);
    }
  }

  // Something this till showed as unfinished turned out to be stored.
  const again = useRef(lookAgain);
  again.current = lookAgain;
  useEffect(() => {
    const look = () => again.current();
    window.addEventListener(LOOK_AGAIN, look);
    return () => window.removeEventListener(LOOK_AGAIN, look);
  }, []);

  // While a payment is uncertain the panel says so; nothing dismisses it. The
  // red messages that say the same take its place, not stand beside it.
  const cutOff = doubt === "pay" && !busy;
  const panelNote = cutOff ? (panelError && [payCut, notCleared, notClosed].includes(panelError) ? null : payCut) : syncNote;

  // Another device worked on the bill that is open here: the list shows a version
  // this till does not have. Taken over once the hands are still and no sheet
  // about this bill is open, so nothing moves under a finger.
  const lastTouch = useRef(0);
  useEffect(() => {
    const touched = () => {
      lastTouch.current = Date.now();
    };
    const on = ["pointerdown", "keydown", "input"] as const;
    on.forEach((e) => window.addEventListener(e, touched, true));
    return () => on.forEach((e) => window.removeEventListener(e, touched, true));
  }, []);
  const calm = useRef<() => boolean>(() => true);
  calm.current = () =>
    !busy && !unsure.current && !(picker || noteFor || lineDiscountFor || voiding || discarding || conflict || moving) && Date.now() - lastTouch.current > 1500;
  useEffect(() => {
    if (!active || ctx.kind !== "open" || active.some((o) => o.id === ctx.id && o.payment === "unpaid" && o.rev === ctx.rev)) return;
    let wait: number;
    const look = () => {
      if (calm.current()) void catchUp("follow");
      else wait = window.setTimeout(look, 300);
    };
    look();
    return () => window.clearTimeout(wait);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ctx]);

  // Between two orders, and one window at a time.
  const asksOldShift = asksNow({
    waiting: askOldShift,
    old: isOldShift(shift),
    lines: cart.length,
    bill: ctx.kind === "open",
    windows: [
      kept, askKept, paying, receiptAsk, browserJob, previewJob, printSheet, shiftSheet, shiftResult, cashSheet, picker, noteFor,
      lineDiscountFor, voiding, discarding, conflict, moving, pinAsk,
    ],
  });

  // ── Panel props, shared by the side panel and the drawer ────────────────
  const panelCtx: PanelContext = ctx.kind === "new" ? { kind: "new" } : { kind: "open", id: ctx.id, title: ctx.title, order: ctx.order, source: ctx.source, dirty };
  const panelLines = cart.map((l) => ({
    uid: l.uid,
    title: displayName(l.item, l.variant),
    modifiers: l.modifiers.map((m) => m.name),
    notes: l.notes,
    qty: l.qty,
    unitPrice: linePrice(l),
    discount: l.discount,
    maxQty: room(l.item, l.variant?.id ?? null, cart.filter((o) => o.uid !== l.uid)),
    guest: l.guest ?? null,
    hasOptions: !isQuickAdd(l.item),
  }));
  const panelSent: SentPanelLine[] = sentLines.map((l, i) => ({
    uid: l.uid ?? `s${i}`,
    title: l.size ? `${l.name} · ${l.size}` : l.name,
    modifiers: l.modifiers,
    notes: l.notes ?? "",
    qty: Number(l.quantity),
    lineTotal: Number(l.line_total ?? 0) - Number(l.line_discount ?? 0),
    discount: Number(l.line_discount ?? 0),
    batch: l.sent_batch ?? 1,
  }));
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (picker || receiptAsk || browserJob || previewJob) return;
      if (askKept) {
        if (kept && !busy) restoreKept(kept);
      } else if (asksOldShift) {
        setAskOldShift(false);
      } else if (discarding) {
        setDiscarding(false);
      } else if (conflict) {
        setConflict(null);
      } else if (moving) {
        moving.answer(null);
      } else if (pinAsk && !busy) {
        setPinAsk(null);
      } else if (voiding && !busy) {
        setVoiding(null);
      } else if (noteFor) {
        setNoteFor(null);
      } else if (lineDiscountFor) {
        setLineDiscountFor(null);
      } else if (cashSheet && !busy) {
        setCashSheet(false);
      } else if (shiftResult) {
        setShiftResult(null);
      } else if (shiftSheet && !busy) {
        setShiftSheet(null);
      } else if (paying && !busy) {
        setPaying(false);
      } else if (printSheet) {
        setPrintSheet(false);
      } else if (drawer) {
        setDrawer(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [askKept, asksOldShift, busy, browserJob, cashSheet, conflict, discarding, drawer, lineDiscountFor, moving, noteFor, paying, picker, pinAsk, previewJob, printSheet, receiptAsk, shiftResult, shiftSheet, voiding]);

  /** What just happened, in the till's own words. Never covers a button. */
  const flashChange = flash
    ? flash.payments.reduce((n, p) => n + (p.tendered && Number(p.tendered) > Number(p.amount) ? Number(p.tendered) - Number(p.amount) : 0), 0)
    : 0;
  const strip = flash ? (
    <div className="till-flash" role="status">
      <span className="till-tick !h-8 !w-8">
        <IconCheck className="h-[18px] w-[18px]" />
      </span>
      <div className="min-w-0 flex-1 py-1">
        <p className="text-[15px] font-bold leading-snug tabular-nums">
          {t("Pesanan", "Order")} {flash.order_no}
          {flash.batch_no ? ` · ${t("Tambahan", "Add-on")} ${flash.batch_no}` : ""} · {t("Lunas", "Paid")} {formatRupiah(flash.total)}
        </p>
        <p className="text-[13.5px] font-medium leading-snug">
          {flashChange > 0 ? `${t("Kembalian", "Change")} ${formatRupiah(flashChange)} · ` : ""}
          {flash.payments.map((p) => `${paymentLabel(p, lang)} ${formatRupiah(p.amount)}`).join(" + ")} · {flash.paper}
        </p>
      </div>
      <button type="button" onClick={() => void printReceiptOf(flash.id)} className="till-text shrink-0 !text-[color:var(--good)]">
        {t("Struk", "Receipt")}
      </button>
      <button type="button" onClick={() => setFlash(null)} className="till-text shrink-0 !px-[13px] !text-[color:var(--good)]" aria-label={t("Tutup", "Close")}>
        <IconClose className="h-[18px] w-[18px]" />
      </button>
    </div>
  ) : toast ? (
    <div className="till-flash" role="status" aria-live="polite" style={toast.bad ? { background: "var(--bad-fill)", color: "var(--on-bad)" } : undefined}>
      <span className="till-tick !h-8 !w-8" style={toast.bad ? { background: "rgba(255, 255, 255, 0.2)" } : undefined}>
        {toast.bad ? <IconClose className="h-4 w-4" /> : <IconCheck className="h-[18px] w-[18px]" />}
      </span>
      <p className="min-w-0 flex-1 py-1.5 text-[15px] font-semibold leading-snug">{toast.text}</p>
      <button type="button" onClick={() => setToast(null)} className="till-text shrink-0 !px-[13px]" style={{ color: "inherit" }} aria-label={t("Tutup", "Close")}>
        <IconClose className="h-[18px] w-[18px]" />
      </button>
    </div>
  ) : null;

  const panel = (onClose?: () => void) => (
    <OrderPanel
      context={panelCtx}
      lines={panelLines}
      sentLines={panelSent}
      bonusLines={bonusLines}
      quote={quote}
      pricing={pricing.state}
      orderType={orderType}
      orderTypes={ctx.kind === "new" ? NEW_TYPES : HELD_TYPES}
      onOrderType={sentLines.length ? null : setOrderType}
      guestName={guestName}
      onGuestName={setGuestName}
      tableLabel={tableLabel}
      onTableLabel={setTableLabel}
      externalRef={externalRef}
      onExternalRef={setExternalRef}
      onQty={changeQty}
      onEdit={(uid) => {
        const l = cart.find((x) => x.uid === uid);
        if (l) setPicker({ item: l.item, editUid: uid, initial: lineSelection(l) });
      }}
      onNote={(uid) => {
        const l = cart.find((x) => x.uid === uid);
        setNoteFor(uid);
        setNoteDraft(l?.notes ?? "");
      }}
      onDiscount={
        // A server from before `nota_total` cannot keep a discount on an open order.
        ctx.kind === "open" && ctx.seen.nota_total === undefined
          ? null
          : (uid) => {
              const l = cart.find((x) => x.uid === uid);
              setLineDiscountFor(uid);
              setLineDiscountDraft(l?.discount ? String(l.discount) : "");
              setLineDiscountAttempted(false);
            }
      }
      onCancelSent={(uid) => {
        const l = panelSent.find((x) => x.uid === uid);
        if (l) setVoiding({ uid, title: l.title, max: l.qty, qty: l.qty, reason: "", error: null });
      }}
      onClear={() => void closePanelWork()}
      onHold={() => void holdCurrent()}
      onSend={tableBill ? () => void sendCurrent() : null}
      onPay={() => openPay()}
      onClose={onClose}
      notice={strip}
      note={panelNote}
      onNoteRead={cutOff ? null : () => setSyncNote(null)}
      error={panelError ?? quoteError ?? shownShort}
      blocked={stockBlocks}
      busy={busy}
    />
  );
  const panelTitle = ctx.kind === "open" ? ctx.title : t("Pesanan baru", "New order");
  const openShiftSheet = (mode: "open" | "close") => {
    setShiftError(null);
    setShiftAttempted(false);
    setShowCounter(false);
    setNoteCounts({});
    if (typedFor.current !== (shift?.id ?? "")) {
      setShiftAmount("");
      setShiftNote("");
    }
    typedFor.current = shift?.id ?? "";
    if (mode === "close") loadShift(); // counted against what the server has now
    shiftForm.opened();
    setShiftSheet(mode);
  };

  return (
    <div className="till">
      <header className="till-headbar max-lg:!py-2">
        <TillBrand name={businessName} />
        <nav aria-label={t("Ruang kerja kasir", "POS workspace")} className="min-w-0 max-lg:order-last max-lg:mt-1 max-lg:w-full min-[1200px]:pl-2">
          <div className="till-tabs" role="tablist">
            {(
              [
                ["new", panelTitle, ctx.kind === "open" ? null : t("Baru", "New"), count],
                ["active", t("Pesanan aktif", "Active orders"), t("Aktif", "Active"), openOrders.length],
                ["history", t("Riwayat transaksi", "Transactions"), t("Riwayat", "Transactions"), null],
              ] as [View, string, string | null, number | null][]
            ).map(([id, label, short, n]) => (
              <button key={id} type="button" role="tab" aria-selected={view === id} aria-label={n ? `${label} ${n}` : label} onClick={() => setView(id)} className="till-tab max-lg:flex-1">
                {/* Short names where the bar is narrow, so none is ever cut off. */}
                <span className={`till-tab-label ${short ? "!max-w-none !whitespace-nowrap max-[1199px]:hidden" : ""}`}>{label}</span>
                {short && <span className="min-[1200px]:hidden">{short}</span>}
                {/* A table's own number must not run into the count: "Teras 12 · 1". */}
                {n !== null && n > 0 && <span className="tabular-nums">{id === "new" && ctx.kind === "open" ? `· ${n}` : n}</span>}
                {id === "active" && toSend > 0 && (
                  <span className="till-dot ml-1" role="img" aria-label={t(`${toSend} pesanan perlu dikirim ke dapur/bar`, `${toSend} orders waiting to be sent to bar/kitchen`)} />
                )}
              </button>
            ))}
          </div>
        </nav>
        <div className="ml-auto flex shrink-0 items-center max-sm:-mr-2">
          {shift === undefined ? null : shift === null ? (
            <button type="button" onClick={() => openShiftSheet("open")} className="till-tool mr-1 !bg-[color:var(--warn-bg)] !px-4 !text-[color:var(--warn)]">
              {t("Buka shift", "Open shift")}
            </button>
          ) : (
            <button type="button" onClick={() => openShiftSheet("close")} className="till-tool !gap-1.5 text-left" title={t("Tutup shift", "Close shift")}>
              <span>
                {isOldShift(shift) ? (
                  <span className="block text-[12.5px] font-semibold leading-tight text-[color:var(--warn)]">
                    {t(`Kas sejak ${shortDateLabel(new Date(shift.opened_at), undefined, lang)}`, `Cash since ${shortDateLabel(new Date(shift.opened_at), undefined, lang)}`)}
                  </span>
                ) : (
                  <span className="ink-soft block text-[12.5px] font-medium leading-tight">{t("Kas seharusnya", "Expected cash")}</span>
                )}
                <span className="block text-[16px] font-bold leading-tight tabular-nums">{formatRupiah(shift.expected_cash ?? shift.opening_float)}</span>
              </span>
              <IconChevronDown className="ink-soft h-4 w-4 shrink-0" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setPrintSheet(true)}
            className="till-tool min-[1200px]:ml-2"
            title={t("Antrean cetak", "Print queue")}
            aria-label={[
              t("Antrean cetak", "Print queue"),
              printQueue.attention > 0 && t(`${printQueue.attention} perlu dicek`, `${printQueue.attention} to check`),
              printQueue.waiting > 0 && t(`${printQueue.waiting} menunggu`, `${printQueue.waiting} waiting`),
            ]
              .filter(Boolean)
              .join(", ")}
            style={{ color: printQueue.attention > 0 ? "var(--bad)" : printQueue.error ? "var(--warn)" : undefined }}
          >
            <IconPrinter className="h-5 w-5 shrink-0" />
            {printQueue.attention > 0 ? (
              <span className="tabular-nums">
                {printQueue.attention}
                <span className="max-[1199px]:hidden">{t(" perlu dicek", printQueue.attention === 1 ? " issue" : " issues")}</span>
              </span>
            ) : printQueue.waiting > 0 ? (
              <span className="tabular-nums max-sm:hidden">
                {printQueue.waiting}
                <span className="max-[1199px]:hidden">{t(" antre", " queued")}</span>
              </span>
            ) : (
              <span className="hidden min-[1200px]:inline">{t("Cetak", "Print")}</span>
            )}
          </button>
          <button type="button" onClick={openCashSheet} className="till-tool" title={t("Kas masuk / keluar", "Cash in / out")} aria-label={t("Kas masuk / keluar", "Cash in / out")}>
            <IconWallet className="h-5 w-5 shrink-0" /> <span className="hidden min-[1200px]:inline">{t("Kas", "Cash")}</span>
          </button>
          <ThemeToggle scope="pos" className="h-12 w-12" />
          <span className="mx-1 h-8 w-px bg-[color:var(--border)] max-sm:hidden" aria-hidden />
          {/* Who is on the till, and the way to hand it over: one control. */}
          <button
            type="button"
            onClick={onLock}
            className="till-tool -mr-2"
            title={t("Kunci kasir", "Lock POS")}
            aria-label={t(`Kasir ${staffName} — kunci kasir`, `Cashier ${staffName} — lock POS`)}
          >
            <span className="till-avatar max-sm:!hidden">{initials(staffName)}</span>
            <span className="hidden max-w-[5rem] truncate min-[1100px]:inline min-[1200px]:max-w-[7rem]">{staffName}</span>
            <IconLock className="h-5 w-5 shrink-0" />
          </button>
        </div>
      </header>

      {/* The same words as the kitchen screen. The orders' own tab says it itself. */}
      {lineDead && view !== "active" && (
        <p className="till-notice till-pad flex-none !rounded-none !py-2.5" data-tone="warn" data-line-dead role="status">
          <b className="font-bold">{t("Terputus", "Offline")}</b>
          {lastGood.current
            ? t(` · data di layar ini dari pukul ${whenAt(lastGood.current)}`, ` · what is on this screen is from ${whenAt(lastGood.current)}`)
            : t(" · data belum bisa dimuat", " · nothing could be loaded yet")}
        </p>
      )}
      <SavedEarlier area="till" />

      {/* A bridge that has stopped cannot say so itself, so this comes from the
          server's own view of when it last heard from the tablet. */}
      {printQueue.alerts.length > 0 && (
        <div className="till-notice till-pad flex flex-none flex-wrap items-center justify-between gap-x-3 !rounded-none !py-1 max-sm:flex-col max-sm:items-start max-sm:!pt-2.5" data-tone="bad" role="alert">
          <span className="min-w-0 flex-1">{printQueue.alerts.join(" ")}</span>
          <button type="button" onClick={() => setPrintSheet(true)} className="till-text -mr-3 !text-[color:inherit] underline underline-offset-4 max-sm:-ml-3">
            {t("Lihat antrean cetak", "View print queue")}
          </button>
        </div>
      )}

      {view === "new" && (
        <main className="till-body">
          <div className="till-scroll till-scroll-under till-pad max-lg:pb-32">
            <div className="till-stick sticky top-0 z-10 bg-[color:var(--canvas)] pt-5">
              <label className="relative block">
                <span className="sr-only">{t("Cari menu", "Search menu")}</span>
                <IconSearch className="pointer-events-none absolute left-4 top-1/2 h-[22px] w-[22px] -translate-y-1/2" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="till-search"
                  placeholder={t("Cari menu", "Search menu")}
                  type="search"
                />
                {search && (
                  <button type="button" onClick={() => setSearch("")} aria-label={t("Hapus pencarian", "Clear search")} className="absolute right-0 top-0 flex h-full w-[3.25rem] items-center justify-center">
                    <IconClose className="h-5 w-5" />
                  </button>
                )}
              </label>
              {/* till-10: jump to one section, or read them all in order */}
              {items === null && !itemsError && (
                <div className="mt-1.5 flex h-12 items-center gap-5 border-b border-[color:var(--border)]" aria-hidden>
                  {["w-14", "w-24", "w-20", "w-24", "w-16"].map((w, i) => (
                    <span key={i} className={`till-skeleton h-5 ${w}`} />
                  ))}
                </div>
              )}
              {groups.length > 1 && (
                <div className="till-cats mt-1.5" role="group" aria-label={t("Kategori menu", "Menu categories")}>
                  {[
                    { name: null as string | null, label: t("Semua", "All"), total: sellable.length },
                    ...groups.map((g) => ({ name: g.name as string | null, label: g.name, total: g.items.length })),
                  ].map((c) => (
                    <button
                      key={c.name ?? "*"}
                      type="button"
                      onClick={() => {
                        setSearch("");
                        setCategory(c.name);
                      }}
                      aria-pressed={!search.trim() && activeCategory === c.name}
                      className="till-cat"
                    >
                      {c.label}
                      <span className="ink-soft ml-1.5 text-[13px] font-medium tabular-nums">{c.total}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {itemsError && items === null && (
              <div className="flex min-h-[24rem] flex-col items-center justify-center px-6 text-center" role="alert">
                <IconAlert className="h-10 w-10 text-[color:var(--ink-soft)]" />
                <p className="mt-4 text-[20px] font-bold tracking-[-0.015em]">{t("Menu belum bisa dimuat", "Could not load the menu")}</p>
                <p className="ink-soft mt-1.5 max-w-[24rem] text-[16px] font-medium leading-relaxed">{itemsError}</p>
                <button type="button" onClick={loadItems} className="till-btn mt-5 !min-h-[3rem] !bg-[color:var(--surface)] !px-6">
                  {t("Coba lagi", "Try again")}
                </button>
              </div>
            )}
            {itemsError && items !== null && (
              <p className="till-notice mt-3 flex items-center justify-between gap-3" data-tone="bad" role="alert">
                {itemsError}
                <button type="button" onClick={loadItems} className="till-text !text-[color:inherit] underline underline-offset-4">
                  {t("Coba lagi", "Try again")}
                </button>
              </p>
            )}
            {items === null ? (
              !itemsError && (
                <div className="till-menu" aria-busy>
                  {Array.from({ length: 10 }).map((_, i) => (
                    <div key={i} className="till-prod">
                      <span className="till-skeleton h-[4.75rem] w-[5.0625rem]" />
                      <span className="till-skeleton h-5 w-36" />
                    </div>
                  ))}
                </div>
              )
            ) : visible.length === 0 ? (
              <div className="px-6 py-20 text-center">
                <p className="text-[20px] font-bold tracking-[-0.015em]">
                  {search ? t(`Tidak ada menu "${search}".`, `No menu items matching "${search}".`) : t("Menu belum diisi", "No menu items yet")}
                </p>
                <p className="ink-soft mt-1.5 text-[16px] font-medium">
                  {search
                    ? t("Coba kata kunci lain atau lihat semua kategori.", "Try another keyword or browse all categories.")
                    : t("Tambahkan barang di dashboard untuk mulai berjualan.", "Add items in the dashboard to start selling.")}
                </p>
                {search && (
                  <button type="button" onClick={() => setSearch("")} className="till-btn mt-5">
                    {t("Hapus pencarian", "Clear search")}
                  </button>
                )}
              </div>
            ) : (
              <>
              {search.trim() && (
                <p className="ink-soft pt-3 text-[14px] font-medium tabular-nums" role="status">
                  {isEn ? `${visible.length} ${visible.length === 1 ? "item" : "items"} found` : `${visible.length} menu ditemukan`}
                </p>
              )}
              <div className="till-menu pb-6 max-lg:pb-32">
                {shown.map((item) => (
                    <ProductRow key={item.id} item={item} inCart={cart.reduce((n, l) => (l.item.id === item.id ? n + l.qty : n), 0)} onOpen={onOpen} />
                  ))}
              </div>
              </>
            )}
          </div>

          {/* Wide till: the order is always in view */}
          <aside className="till-side max-lg:!hidden">{panel()}</aside>

          {/* Narrow till: a summary that opens the order */}
          <div className="fixed inset-x-0 bottom-0 z-20 border-t border-[color:var(--border)] bg-[color:var(--surface)] px-5 pb-4 pt-3 lg:hidden">
            {strip && !drawer && <div className="mb-3">{strip}</div>}
            {!drawer && panelNote && (
              <div role="status" className={`till-notice mb-3 ${cutOff ? "" : "flex items-start gap-1 !pr-1"}`} data-tone="warn">
                <span className="min-w-0 flex-1">{panelNote}</span>
                {!cutOff && (
                  <button type="button" onClick={() => setSyncNote(null)} aria-label={t("Tutup pesan", "Dismiss message")} className="till-text -my-2.5 shrink-0 !px-[13px] !text-[color:var(--warn)]">
                    <IconClose className="h-[18px] w-[18px]" />
                  </button>
                )}
              </div>
            )}
            {!drawer && (panelError ?? shownShort) && (
              <p role="alert" className="till-notice mb-3" data-tone="bad">
                {panelError ?? shownShort}
              </p>
            )}
            <div className="flex items-center gap-3 max-[439px]:gap-2">
              <button type="button" onClick={() => setDrawer(true)} className="min-w-0 flex-1 text-left" aria-label={t("Lihat pesanan", "View order")}>
                {/* On a phone it takes a second line: what blocks Bayar has to be readable. */}
                <span className="ink-soft block truncate text-[14px] font-medium max-[439px]:line-clamp-2 max-[439px]:whitespace-normal max-[439px]:leading-tight">
                  {ctx.kind === "open" ? panelTitle : <span className="max-[439px]:hidden">{panelTitle}</span>}
                  <span className={ctx.kind === "open" ? "" : "max-[439px]:hidden"}> · </span>
                  {count > 0
                    ? isEn
                      ? `${count} ${sentLines.length ? "new " : ""}${count === 1 ? "item" : "items"} · view`
                      : `${count} item${sentLines.length ? " baru" : ""} · lihat`
                    : sentLines.length
                      ? t("semua terkirim", "all sent")
                      : t("kosong", "empty")}
                  {tableBill && cart.length > 0 && !tableLabel.trim() && <span className="font-semibold text-[color:var(--ink)]">{t(" · isi nomor meja", " · enter table no.")}</span>}
                  {count > 0 && !orderType && <span className="font-semibold text-[color:var(--ink)]">{t(" · pilih jenis pesanan", " · choose order type")}</span>}
                  {quoteError && <span className="text-[color:var(--bad)]">{t(" · total belum bisa dihitung", " · could not calculate total")}</span>}
                </span>
                {totalKnown || pricing.state === "ok" || pricing.state === "brief" ? (
                  <span className="block whitespace-nowrap text-[28px] font-bold leading-tight tabular-nums tracking-[-0.03em] max-[439px]:text-[22px]">{formatRupiah(cartTotal)}</span>
                ) : (
                  <span className="ink-soft block text-[22px] font-semibold leading-[35px]">{waiting}</span>
                )}
              </button>
              <button type="button" onClick={() => setDrawer(true)} className="till-btn till-btn-lg max-[439px]:!px-3.5">
                {t("Pesanan", "Order")}
              </button>
              {tableBill && cart.length > 0 ? (
                <button type="button" onClick={() => void sendCurrent()} disabled={busy || stockBlocks || !tableLabel.trim()} className="till-btn till-btn-lg max-[439px]:!px-3.5" data-tone="primary">
                  {t("Kirim", "Send")}
                </button>
              ) : (
                <button type="button" onClick={() => openPay()} disabled={(!totalKnown && !cutOff) || stockBlocks || busy || !orderType} className="till-btn till-btn-lg max-[439px]:!px-3.5" data-tone="primary">
                  {t("Bayar", "Pay")}
                </button>
              )}
            </div>
          </div>
          {drawer && (
            <Arriving className="till-scrim lg:!hidden" onClick={() => setDrawer(false)}>
              <div role="dialog" aria-modal="true" aria-label={t("Ringkasan pesanan", "Order summary")} className="till-drawer" onClick={(e) => e.stopPropagation()}>
                {panel(() => setDrawer(false))}
              </div>
            </Arriving>
          )}
        </main>
      )}

      {view === "active" && (
        <ActiveOrders
          orders={active}
          stale={active === null}
          error={activeError}
          busyId={busyId}
          actions={actions}
          onRetry={() => void loadActive()}
          notice={strip}
          printSlot={(o) => (
            <div className="mt-4">
              <p className="text-[15px] font-semibold">{t("Cetakan", "Print jobs")}</p>
              <ul>
                {o.print_jobs.map((p) => {
                  const st = printStatusMeta(p.status, lang);
                  return (
                    <PrintJobRow
                      key={p.job_id}
                      compact
                      job={{ id: p.job_id, status: p.status, printer: p.printer }}
                      title={printKindLabel(p.kind, lang, p.moved)}
                      meta={
                        <>
                          {printerLabel(p.printer, lang)}
                          {p.batch ? (p.batch > 1 ? t(` · tambahan ${p.batch - 1}`, ` · add-on ${p.batch - 1}`) : t(" · kiriman pertama", " · first batch")) : ""}
                          {p.reprints ? t(` · cetak ulang ${p.reprints}×`, ` · reprinted ${p.reprints}×`) : ""}
                        </>
                      }
                      pill={<span className={`${st.cls} shrink-0`}>{st.text}</span>}
                      token={token}
                      onChanged={() => {
                        void loadActive();
                        void printQueue.load();
                      }}
                      onBrowserPrint={setBrowserJob}
                      onPreview={setPreviewJob}
                    />
                  );
                })}
              </ul>
            </div>
          )}
        />
      )}

      {view === "history" && (
        <TransactionsView
          token={token}
          staffName={staffName}
          businessName={businessName}
          whatsappLive={!!config?.whatsapp_receipts}
          onReversed={() => {
            loadShift();
            loadItems();
            void loadActive();
          }}
        />
      )}

      {/* Elsewhere the news sits at the foot of the list, clear of the panel. */}
      {strip && view !== "new" && (
        <div className="till-news pointer-events-none fixed bottom-5 left-0 z-[70] w-full px-[var(--till-gap)] lg:w-[calc(100%-var(--till-panel))]">
          <div className="pointer-events-auto mx-auto max-w-[34rem]">{strip}</div>
        </div>
      )}

      {picker && (
        <PosProductPicker
          key={`${picker.item.id}:${picker.editUid ?? "new"}`}
          product={itemById.get(picker.item.id) ?? picker.item}
          category={picker.item.menu_category}
          initial={picker.initial}
          editing={picker.editUid !== null}
          roomOf={(sizeId) => room(itemById.get(picker.item.id) ?? picker.item, sizeId, cart.filter((l) => l.uid !== picker.editUid))}
          meta={
            picker.item.made_to_order
              ? t("dibuat saat dipesan", "made to order")
              : t(`sisa ${formatQty(leftOf(itemById.get(picker.item.id) ?? picker.item))} ${picker.item.unit}`, `${formatQty(leftOf(itemById.get(picker.item.id) ?? picker.item))} ${picker.item.unit} left`)
          }
          onSubmit={(sel) => {
            putInCart(itemById.get(picker.item.id) ?? picker.item, sel, picker.editUid);
            setPicker(null);
          }}
          onRemove={() => {
            if (picker.editUid) setCart((c) => c.filter((l) => l.uid !== picker.editUid));
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}

      {lineDiscountFor && (() => {
        const target = cart.find((l) => l.uid === lineDiscountFor);
        const gross = target ? linePrice(target) * target.qty : 0;
        const value = Number(lineDiscountDraft || 0);
        const after = Math.max(0, gross - value);
        const discountMissing = !(value > 0)
          ? t("Isi potongannya", "Enter discount amount")
          : value > gross
            ? t(`Diskon tidak boleh lebih dari ${formatRupiah(gross)}`, `Discount cannot exceed ${formatRupiah(gross)}`)
            : null;
        const pctPresets = [10, 15, 20]
          .map((p) => ({ label: `${p}%`, amount: Math.round((gross * p) / 10000) * 100 }))
          .filter((x) => x.amount > 0 && x.amount <= gross);
        const fixedPresets = [2000, 5000, 10000]
          .filter((a) => a < gross)
          .map((a) => ({ label: formatRupiah(a, lang), amount: a }));
        const presets = [...pctPresets, ...fixedPresets].slice(0, 6);
        const save = () => {
          if (discountMissing) {
            setLineDiscountAttempted(true);
            document.getElementById("line-discount-amount")?.focus();
            return;
          }
          setCart((c) => c.map((l) => (l.uid === lineDiscountFor ? { ...l, discount: value } : l)));
          setLineDiscountFor(null);
          setLineDiscountAttempted(false);
        };
        const showDiscountError = lineDiscountAttempted && !!discountMissing;
        return (
          <Sheet
            z={60}
            title={t("Diskon item", "Item discount")}
            sub={target ? `${displayName(target.item, target.variant)} · ${formatRupiah(gross)}` : t("Potongan untuk baris ini saja", "Discount for this line only")}
            onClose={() => setLineDiscountFor(null)}
            footer={
              <>
                <div className="flex gap-3">
                  {target && target.discount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setCart((c) => c.map((l) => (l.uid === lineDiscountFor ? { ...l, discount: 0 } : l)));
                        setLineDiscountFor(null);
                      }}
                      className="till-btn till-btn-lg"
                      data-tone="bad"
                    >
                      {t("Hapus", "Remove")}
                    </button>
                  )}
                  <button type="button" onClick={() => setLineDiscountFor(null)} className="till-btn till-btn-lg min-w-[7.5rem]">
                    {t("Batal", "Cancel")}
                  </button>
                  <button type="button" onClick={save} aria-disabled={!!discountMissing || undefined} className="till-btn till-btn-lg flex-1" data-tone="primary">
                    {t("Simpan", "Save")}
                  </button>
                </div>
                <Hint missing={discountMissing} blocked={showDiscountError} />
              </>
            }
          >
            <SheetBody>
              <label className="mb-2 block text-[16px] font-semibold" htmlFor="line-discount-amount">
                {t("Potongan (Rp)", "Discount (Rp)")}
              </label>
              <MoneyField
                big
                id="line-discount-amount"
                autoFocus
                maxDigits={9}
                value={lineDiscountDraft}
                onValue={(v) => {
                  setLineDiscountDraft(v);
                  setLineDiscountAttempted(false);
                }}
                onKeyDown={(e) => e.key === "Enter" && save()}
                aria-required="true"
                invalid={showDiscountError}
              />
              {presets.length > 0 && (
                <div className="mt-3 grid grid-cols-3 gap-2" role="group" aria-label={t("Pilihan cepat diskon", "Quick discount presets")}>
                  {presets.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      aria-pressed={value === p.amount}
                      onClick={() => {
                        setLineDiscountDraft(String(p.amount));
                        setLineDiscountAttempted(false);
                      }}
                      className="till-btn tabular-nums"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              )}
              {gross > 0 && value > 0 && value <= gross && (
                <dl className="mt-5">
                  <Figure
                    strong
                    label={t("Harga setelah diskon", "Price after discount")}
                    value={
                      <>
                        <span className="ink-soft mr-2.5 text-[16px] font-medium tracking-normal line-through">{formatRupiah(gross)}</span>
                        {formatRupiah(after)}
                      </>
                    }
                  />
                </dl>
              )}
              {(pricing.last?.discount_requires_pin ?? true) && (
                <p className="ink-soft mt-4 text-[15px] font-medium">{t("Saat dikirim atau dibayar perlu PIN pemilik atau manajer.", "Sending or paying will need an owner or manager PIN.")}</p>
              )}
            </SheetBody>
          </Sheet>
        );
      })()}

      {noteFor && (() => {
        const target = cart.find((l) => l.uid === noteFor);
        const { chips: quickNotes, placeholder: notePlaceholder } = quickNotesFor(itemNoteKind(target?.item), lang);
        const save = (text: string) => {
          setCart((c) => c.map((l) => (l.uid === noteFor ? { ...l, notes: text.trim() } : l)));
          setNoteFor(null);
        };
        return (
          <Sheet
            z={60}
            title={t("Catatan item", "Item note")}
            sub={target ? `${target.item.name} · ${t("ikut tercetak di slip bar/dapur", "prints on bar/kitchen slip")}` : t("Ikut tercetak di slip bar/dapur", "Prints on bar/kitchen slip")}
            onClose={() => setNoteFor(null)}
            footer={
              <div className="flex gap-3 pb-7">
                {target?.notes && (
                  <button type="button" onClick={() => save("")} className="till-btn till-btn-lg" data-tone="bad">
                    {t("Hapus", "Remove")}
                  </button>
                )}
                <button type="button" onClick={() => setNoteFor(null)} className="till-btn till-btn-lg min-w-[7.5rem]">
                  {t("Batal", "Cancel")}
                </button>
                <button type="button" onClick={() => save(noteDraft)} disabled={noteDraft.trim() === (target?.notes ?? "")} className="till-btn till-btn-lg flex-1" data-tone="primary">
                  {t("Simpan catatan", "Save note")}
                </button>
              </div>
            }
          >
            <SheetBody>
              <label className="mb-2 block text-[16px] font-semibold" htmlFor="line-note">
                {t("Catatan", "Note")}
              </label>
              <input
                id="line-note"
                autoFocus
                value={noteDraft}
                maxLength={200}
                onChange={(e) => setNoteDraft(e.target.value.slice(0, 200))}
                onKeyDown={(e) => e.key === "Enter" && save(noteDraft)}
                className="till-field !h-14"
                placeholder={notePlaceholder}
                aria-label={t("Catatan untuk bar/dapur", "Note for bar/kitchen")}
              />
              <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label={t("Catatan cepat", "Quick notes")}>
                {quickNotes.map((phrase) => (
                  <button
                    key={phrase}
                    type="button"
                    aria-pressed={noteDraft.split(",").some((p) => p.trim().toLowerCase() === phrase.toLowerCase())}
                    onClick={() => setNoteDraft((cur) => toggleQuickNote(cur, phrase))}
                    className="till-btn"
                  >
                    {phrase}
                  </button>
                ))}
              </div>
            </SheetBody>
          </Sheet>
        );
      })()}

      {paying && (() => {
        const totalItemCount = count + sentLines.reduce((n, l) => n + Number(l.quantity), 0);
        const changeDue = payMode === "cash" && totalKnown && tenderedValue > cashAmount ? tenderedValue - cashAmount : 0;
        const changeParts = changeDue > 0 ? changeBreakdown(changeDue, lang) : [];
        const cashOptions = payMode === "cash" && cashAmount > 0 ? quickCashOptions(cashAmount) : [];
        const totalSavings =
          Number(quote?.discount_total ?? 0) + Number(quote?.promo_total ?? 0) + Number(quote?.voucher_total ?? 0) + pointsAmount;
        const showPinError = Boolean(blockedPay?.pin && pinInvalid);
        const billLines = [
          ...panelSent.map((l) => ({ key: `s${l.uid}`, qty: l.qty, title: l.title, each: (l.lineTotal + l.discount) / (l.qty || 1), detail: l.modifiers.join(", "), notes: l.notes, discount: l.discount, total: l.lineTotal })),
          ...panelLines.map((l) => ({ key: l.uid, qty: l.qty, title: l.title, each: l.unitPrice, detail: l.modifiers.join(", "), notes: l.notes, discount: l.discount, total: l.unitPrice * l.qty - l.discount })),
        ];
        // The guest holds the bill that was printed for the table. When the till
        // asks something else, it says why.
        const nota = ctx.kind === "open" && ctx.seen.nota_total != null ? Number(ctx.seen.nota_total) : null;
        const notaMoved =
          quote && nota !== null && nota !== Number(quote.total)
            ? [
                cart.length > 0 && t("item belum dikirim", "unsent items"),
                ctx.kind === "open" && ctx.seen.cancelled_lines.length > 0 && t("item dibatalkan", "voided items"),
                Number(billDiscount || 0) > 0 && t("diskon struk", "bill discount"),
                Number(quote.voucher_total) > 0 && "voucher",
                promosGone((quote.promos_short ?? []).filter((p) => ctx.kind === "open" && ctx.seen.nota_promos?.includes(p.name))),
              ].filter(Boolean).join(", ") || t("harga atau pajak diperbarui", "updated prices or tax")
            : null;
        const label = "mb-2 block text-[15px] font-semibold";
        return (
          <Arriving role="dialog" aria-modal="true" aria-label={t("Pembayaran", "Payment")} className="till till-full till-fade z-[55]">
            <StepHeader businessName={businessName} title={t("Bayar", "Pay")} staffName={staffName} />
            <div className="till-body max-lg:!block max-lg:overflow-y-auto">
              <div className="till-scroll till-pad flex flex-col pb-6 pt-5 max-lg:!overflow-visible">
                <p className={label}>{t("Cara bayar", "Payment method")}</p>
                <div className="grid grid-cols-3 gap-2.5" role="group" aria-label={t("Cara bayar", "Payment method")}>
                  {(
                    [
                      ...(orderType === "pickup" ? [["app", t("Via aplikasi", "Paid in app")]] : []),
                      ["cash", t("Tunai", "Cash")],
                      ["qris", "QRIS"],
                      ...(orderType === "pickup" ? [] : [["split", t("Tunai + QRIS", "Cash + QRIS")]]),
                    ] as [PayMode, string][]
                  ).map(([mode, text]) => (
                    <button key={mode} type="button" onClick={() => typePay({ way: { mode, ojol: orderType === "pickup" } })} aria-pressed={payMode === mode} className="till-opt !text-[18px]">
                      {text}
                      {payMode === mode && <Tick />}
                    </button>
                  ))}
                </div>

                {payMode === "cash" && (cashAmount > 0 || !totalKnown) && (
                  <>
                    <div className="mt-5 flex items-baseline gap-3">
                      <label className="mb-2 text-[15px] font-semibold" htmlFor="tendered">
                        {t("Uang diterima", "Cash tendered")}
                      </label>
                      <span className="ink-soft text-[15px] font-medium">{t("opsional, untuk kembalian", "optional, to work out change")}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 min-[1200px]:grid-cols-[minmax(0,1.45fr)_repeat(4,minmax(0,1fr))]">
                      <div className="relative col-span-2 sm:col-span-4 min-[1200px]:!col-span-1">
                        <MoneyField
                          id="tendered"
                          value={tendered}
                          onValue={(v) => typePay({ tendered: v })}
                          placeholder={totalKnown ? formatRupiah(cashAmount).replace(/^-?Rp\s*/, "") : "0"}
                          className="!min-h-[3.875rem] !text-[22px] !font-bold tracking-[-0.02em]"
                          invalid={showCashError}
                        />
                        {tendered && (
                          <button type="button" onClick={() => typePay({ tendered: "" })} aria-label={t("Hapus", "Clear")} className="absolute right-0 top-0 flex h-[3.875rem] w-11 items-center justify-center rounded-xl">
                            <IconClose className="h-[18px] w-[18px]" />
                          </button>
                        )}
                      </div>
                      {/* Keeps the row while there is no total to suggest notes for. */}
                      {!totalKnown && <span className="till-opt invisible" aria-hidden />}
                      {cashOptions.map((v) => {
                        const on = tendered === "" ? v === cashAmount : tenderedValue === v;
                        return (
                          <button key={v} type="button" onClick={() => typePay({ tendered: String(v) })} aria-pressed={on} className="till-opt !justify-center whitespace-nowrap !px-1.5 !text-[15px] tabular-nums">
                            {v === cashAmount ? t("Uang pas", "Exact") : formatRupiah(v, lang)}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                {payMode === "split" && (
                  <>
                    <div className="mt-5 flex items-baseline gap-3">
                      <label className="mb-2 text-[15px] font-semibold" htmlFor="cash-part">
                        {t("Bagian tunai", "Cash portion")}
                      </label>
                      <span className="ink-soft text-[15px] font-medium">{t("sisanya QRIS", "the rest by QRIS")}</span>
                    </div>
                    <div className="flex gap-2.5">
                      <div className="min-w-0 flex-1">
                        <MoneyField
                          id="cash-part"
                          value={cashPart}
                          onValue={(v) => typePay({ cashPart: v })}
                          aria-required="true"
                          invalid={showSplitError}
                          className="!min-h-[3.875rem] !text-[22px] !font-bold tracking-[-0.02em]"
                        />
                      </div>
                      {moneyDue >= 2000 && (
                        <button type="button" onClick={() => typePay({ cashPart: String(Math.round(moneyDue / 2 / 1000) * 1000) })} className="till-btn !min-h-[3.875rem] shrink-0 !px-5 !text-[16px]">
                          {t("Bagi 50 / 50", "Split 50 / 50")}
                        </button>
                      )}
                    </div>
                  </>
                )}

                {/* The one number that matters now, readable from an arm's length. */}
                <div className="flex min-h-[8.5rem] shrink-0 grow basis-auto flex-col justify-center py-4" role="status">
                  {shownShort ? (
                    // No amount: the server will refuse this payment, so nobody is asked for it.
                    <>
                      <p className="text-[24px] font-bold leading-snug tracking-[-0.02em] text-[color:var(--bad)] min-[1200px]:text-[28px]">{t("Jangan terima uangnya dulu", "Do not take the money yet")}</p>
                      <p className="mt-3 max-w-[36rem] text-[18px] font-semibold leading-snug">{shownShort}</p>
                      <p className="ink-soft mt-2 max-w-[36rem] text-[16px] font-medium leading-snug">{t("Tekan Ubah pesanan, lalu hapus atau ganti menunya. Sudah telanjur dibayar? Kembalikan uangnya.", "Press Edit order, then remove or change the item. Paid already? Give the money back.")}</p>
                    </>
                  ) : payMode === "split" ? (
                    <>
                      <div className="grid grid-cols-2 gap-6">
                        {(
                          [
                            [t("Tunai", "Cash"), cashAmount],
                            ["QRIS", totalKnown ? Math.max(0, qrisAmount) : null],
                          ] as [string, number | null][]
                        ).map(([text, amount]) => (
                          <div key={text}>
                            <p className="ink-soft text-[17px] font-semibold">{text}</p>
                            <BigFigure className={`mt-2 ${amount === null ? "ink-soft" : ""}`} max={2.75} text={amount === null ? waiting : formatRupiah(amount)} />
                          </div>
                        ))}
                      </div>
                      {!totalKnown ? (
                        <p className="mt-4 text-[16px]">&nbsp;</p>
                      ) : !splitValid && cashPart !== "" ? (
                        <p className={`mt-4 text-[16px] font-medium ${showSplitError ? "text-[color:var(--bad)]" : "ink-soft"}`}>
                          {t("Bagian tunai harus di antara 0 dan total.", "Cash portion must be between 0 and the total.")}
                        </p>
                      ) : (
                        <p className="ink-soft mt-4 text-[16px] font-medium tabular-nums">
                          {formatRupiah(cashAmount)} + {formatRupiah(Math.max(0, qrisAmount))} = {formatRupiah(moneyDue)}
                        </p>
                      )}
                    </>
                  ) : payMode === "qris" || payMode === "app" ? (
                    <>
                      <p className="ink-soft text-[18px] font-semibold">{payMode === "qris" ? t("Minta pelanggan memindai QRIS sebesar", "Ask customer to scan QRIS for") : t("Sudah dibayar di aplikasi ojol", "Already paid in delivery app")}</p>
                      <BigFigure className={`mt-3 ${totalKnown ? "" : "ink-soft"}`} max={4.5} text={totalKnown ? formatRupiah(payMode === "qris" ? qrisAmount : appAmount) : waiting} />
                      <p className="ink-soft mt-4 max-w-[36rem] text-[16px] font-medium leading-snug">
                        {payMode === "qris"
                          ? t("Pastikan notifikasi dana masuk sudah muncul sebelum menekan Terima.", "Confirm the incoming payment notification before tapping Charge.")
                          : t(
                              "Uang ini ditagih ke aplikasinya dan tidak masuk ke laci kas tunai.",
                              "This settles with the delivery app and does not enter the cash drawer."
                            )}
                      </p>
                    </>
                  ) : !totalKnown ? (
                    <p className="ink-soft text-[24px] font-bold leading-snug tracking-[-0.02em] min-[1200px]:text-[28px]">{waiting}</p>
                  ) : tenderedShort ? (
                    <>
                      <p className={`text-[18px] font-semibold ${showCashError ? "text-[color:var(--bad)]" : "ink-soft"}`}>{t("Kurang", "Short by")}</p>
                      <BigFigure className={`mt-3 ${showCashError ? "text-[color:var(--bad)]" : "ink-soft"}`} max={4.5} text={formatRupiah(cashAmount - tenderedValue)} />
                      <p className="ink-soft mt-4 text-[16px] font-medium tabular-nums">
                        {formatRupiah(tenderedValue)} {t("diterima", "received")} − {formatRupiah(cashAmount)} {t("tagihan", "bill")}
                      </p>
                    </>
                  ) : changeDue === 0 ? (
                    <p className="text-[24px] font-bold leading-snug tracking-[-0.02em] min-[1200px]:text-[28px]">{t("Uang pas. Tidak ada kembalian.", "Exact cash. No change due.")}</p>
                  ) : (
                    <>
                      <p className="ink-soft text-[18px] font-semibold">{t("Kembalian", "Change")}</p>
                      <BigFigure className="mt-3" max={4.5} text={formatRupiah(changeDue)} />
                      <p className="ink-soft mt-4 text-[16px] font-medium tabular-nums">
                        {`${formatRupiah(tenderedValue)} ${t("diterima", "received")} − ${formatRupiah(cashAmount)} ${t("tagihan", "bill")}`}
                      </p>
                      {changeParts.length > 0 && (
                        <p className="mt-1 text-[16px] font-semibold tabular-nums" aria-label={t("Pecahan kembalian", "Change breakdown")}>
                          {changeParts.map((cp) => `${cp.count}× ${cp.label}`).join("  +  ")}
                        </p>
                      )}
                    </>
                  )}
                </div>

                {orderType === "delivery" && (
                  <div className="mb-3 grid grid-cols-2 gap-2.5">
                    <input
                      ref={deliveryPhoneRef}
                      inputMode="tel"
                      value={deliveryPhone}
                      onChange={(e) => typePay({ deliveryPhone: e.target.value.slice(0, 32) })}
                      className="till-field tabular-nums"
                      placeholder={customer?.phone ? `${t("HP", "Phone")}: ${customer.phone}` : t("Nomor HP penerima", "Recipient phone number")}
                      aria-required={!customer?.phone || undefined}
                      aria-invalid={showDeliveryPhoneError || undefined}
                    />
                    <input
                      ref={deliveryAddressRef}
                      value={deliveryAddress}
                      onChange={(e) => typePay({ deliveryAddress: e.target.value.slice(0, 300) })}
                      className="till-field"
                      placeholder={t("Alamat pengantaran", "Delivery address")}
                      aria-required="true"
                      aria-invalid={showDeliveryAddressError || undefined}
                    />
                  </div>
                )}

                {customerNew && !customer && (
                  <div className="mb-3">
                    <p className={label}>{t("Pelanggan baru", "New customer")}</p>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-[1fr_1fr_auto_auto]">
                      <input
                        ref={customerNameRef}
                        autoFocus
                        value={customerNew.name}
                        onChange={(e) => {
                          typePay({ customerNew: { ...customerNew, name: e.target.value } });
                          setCustomerAttempted(false);
                        }}
                        className="till-field"
                        placeholder={t("Nama", "Name")}
                        aria-required="true"
                        aria-invalid={(customerAttempted && !customerNew.name.trim()) || undefined}
                      />
                      <input inputMode="tel" value={customerNew.phone} onChange={(e) => typePay({ customerNew: { ...customerNew, phone: e.target.value } })} className="till-field tabular-nums" placeholder={t("Nomor HP", "Phone number")} />
                      <button
                        type="button"
                        onClick={() => {
                          typePay({ customerNew: null });
                          setCustomerAttempted(false);
                        }}
                        className="till-btn"
                      >
                        {t("Batal", "Cancel")}
                      </button>
                      <button type="button" onClick={quickAddCustomer} aria-disabled={!customerNew.name.trim() || undefined} className="till-btn" data-tone="primary">
                        {t("Simpan pelanggan", "Save customer")}
                      </button>
                    </div>
                    {(customerError || (customerAttempted && !customerNew.name.trim())) && (
                      <p className="mt-1.5 text-[14px] font-semibold text-[color:var(--bad)]" role="alert">
                        {customerError ?? t("Isi nama pelanggan", "Enter customer name")}
                      </p>
                    )}
                  </div>
                )}

                <div className="relative grid gap-2.5 sm:grid-cols-3">
                  <div className="min-w-0 max-sm:relative">
                    <span className={label}>
                      {t("Pelanggan", "Customer")} <span className="ink-soft font-medium">{t("opsional", "optional")}</span>
                    </span>
                    {customer ? (
                      <div className="flex min-h-[3.125rem] items-center gap-1 rounded-[0.875rem] bg-[color:var(--accent-soft)] pl-3.5 shadow-[inset_0_0_0_2px_var(--accent)]">
                        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">
                          {customer.name}
                          {loyalty?.is_active ? <span className="ink-soft font-medium"> · {formatQty(customer.points_balance, lang)} {t("poin", "pts")}</span> : customer.phone ? <span className="ink-soft font-medium"> · {customer.phone}</span> : null}
                        </span>
                        <button
                          type="button"
                          onClick={() => typePay({ customer: null, usePoints: false })}
                          className="till-text"
                        >
                          {t("Ganti", "Change")}
                        </button>
                      </div>
                    ) : (
                      <>
                        <input value={customerQuery} onChange={(e) => typePay({ customerQuery: e.target.value })} className="till-field" placeholder={t("Nama atau nomor HP", "Name or phone")} aria-label={t("Cari nama atau nomor HP", "Search name or phone")} />
                        {!customerNew && (customerMatches.length > 0 || customerQuery.trim().length >= 2) && (
                          <ul className="absolute inset-x-0 bottom-full z-10 mb-2 max-h-[18rem] overflow-y-auto overscroll-contain rounded-2xl bg-[color:var(--till-front)] p-1.5" style={{ boxShadow: "var(--till-front-shadow)" }}>
                            {customerMatches.map((m) => (
                              <li key={m.id}>
                                <button
                                  type="button"
                                  onClick={() => typePay({ customer: m, customerQuery: "" })}
                                  className="till-text !min-h-[3.25rem] w-full !justify-between gap-4 text-left leading-snug"
                                >
                                  <span className="min-w-0 [overflow-wrap:anywhere]">{m.name}</span>
                                  {m.phone && <span className="ink-soft shrink-0 text-[14px] font-medium tabular-nums">{m.phone}</span>}
                                </button>
                              </li>
                            ))}
                            {searchLost && (
                              <li role="alert" className="px-3 py-2 text-[14px] font-semibold leading-snug text-[color:var(--bad)]">
                                {t("Belum bisa mencari pelanggan. Periksa internet, lalu ketik lagi.", "Could not search customers. Check the internet, then type again.")}
                              </li>
                            )}
                            <li>
                              <button
                                type="button"
                                onClick={() => {
                                  const q = customerQuery.trim();
                                  typePay({ customerNew: /^[\d+\s-]+$/.test(q) ? { name: "", phone: q } : { name: q, phone: "" } });
                                }}
                                className="till-text !min-h-[3rem] w-full gap-2 text-left !text-[color:var(--accent)]"
                              >
                                <IconPlus className="h-4 w-4 shrink-0" />
                                <span className="min-w-0 leading-snug [overflow-wrap:anywhere]">
                                  {t("Pelanggan baru", "New customer")} &ldquo;{customerQuery.trim()}&rdquo;
                                </span>
                              </button>
                            </li>
                          </ul>
                        )}
                      </>
                    )}
                  </div>
                  <div className="min-w-0">
                    <label className="block">
                      <span className={`${label} truncate`}>{t("Kode voucher", "Voucher code")}</span>
                      <input
                        value={voucherCode}
                        onChange={(e) => typePay({ voucherCode: e.target.value.toUpperCase() })}
                        className="till-field"
                        placeholder={t("HEMAT5", "SAVE5")}
                        aria-invalid={Boolean(quote?.voucher_error && voucherCode.trim()) || undefined}
                        aria-describedby="voucher-error"
                      />
                    </label>
                    {quote?.voucher_error && voucherCode.trim() && (
                      <p id="voucher-error" role="status" className="mt-1.5 text-[14px] font-semibold leading-snug text-[color:var(--bad)]">
                        {translateApiError(quote.voucher_error, lang)}
                      </p>
                    )}
                  </div>
                  <label className="block min-w-0">
                    <span className={`${label} truncate`}>{t("Diskon struk (Rp)", "Bill discount (Rp)")}</span>
                    <MoneyField value={billDiscount} onValue={(v) => typePay({ billDiscount: v })} />
                  </label>
                </div>
                {loyalty?.is_active && customer && customer.points_balance >= (loyalty.min_redeem_points || 1) && (
                  <label className="mt-3 flex min-h-[3.125rem] cursor-pointer items-center gap-3 text-[16px] font-semibold">
                    <input type="checkbox" checked={usePoints} onChange={(e) => typePay({ usePoints: e.target.checked })} />
                    <span className="flex-1">
                      {t("Pakai poin", "Use points")} <span className="ink-soft font-medium">({formatQty(customer.points_balance, lang)} {t("poin", "pts")})</span>
                    </span>
                    {pointsAmount > 0 && <span className="tabular-nums text-[color:var(--good)]">−{formatRupiah(pointsAmount)}</span>}
                  </label>
                )}

                {/* Not "Kembali": on a payment screen that word is the change handed back. */}
                <div className="mt-4 min-[1200px]:mt-5">
                  <button type="button" onClick={() => setPaying(false)} disabled={busy} className="till-btn till-btn-lg min-w-[11.75rem] max-[1199px]:!min-h-12">
                    {t("Ubah pesanan", "Edit order")}
                  </button>
                </div>
              </div>

              <aside className="till-side" aria-label={t("Total tagihan", "Amount due")}>
                <div className="till-pad flex-none pt-5">
                  <h2 className="text-[26px] font-bold leading-tight tracking-[-0.025em]">{t("Tagihan", "Bill")}</h2>
                  <p className="ink-soft mt-1 text-[15px] font-medium leading-snug tabular-nums">
                    {ctx.kind === "open" ? `${[panelTitle, ctx.order].filter(Boolean).join(" · ")} · ` : ""}
                    {totalItemCount} {isEn ? (totalItemCount === 1 ? "item" : "items") : "item"} · {orderType ? `${serviceLabel(orderType, lang)} · ` : ""}
                    {t("belum dibayar", "unpaid")}
                  </p>
                </div>
                <ul className="till-scroll till-pad mt-2 flex-1 max-lg:!overflow-visible">
                  {billLines.map((l) => (
                    <li key={l.key} className="flex gap-3 border-b border-[color:var(--border)] py-3.5 text-[17px] font-semibold leading-snug">
                      <span className="w-7 shrink-0 tabular-nums">{l.qty}×</span>
                      <div className="min-w-0 flex-1">
                        <p>{l.title}</p>
                        <p className="ink-soft mt-0.5 text-[14px] font-medium">
                          {[
                            l.qty > 1 || !l.detail ? `${formatRupiah(l.each)} ${t("per item", "each")}` : null,
                            l.detail || null,
                            l.notes ? `“${l.notes}”` : null,
                            l.discount > 0 ? `${t("diskon", "discount")} ${formatRupiah(l.discount)}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      </div>
                      <span className="shrink-0 tabular-nums">{formatRupiah(l.total)}</span>
                    </li>
                  ))}
                  {bonusLines.map((l) => (
                    <li key={l.key} className="flex gap-3 border-b border-[color:var(--border)] py-3.5 text-[17px] font-semibold leading-snug">
                      <span className="w-7 shrink-0 tabular-nums">{l.qty}×</span>
                      <div className="min-w-0 flex-1">
                        <p>{l.title}</p>
                        <p className="mt-0.5 text-[14px] font-medium text-[color:var(--good)]">{t("Gratis", "Free")} · {l.promo}</p>
                      </div>
                      <span className="shrink-0 tabular-nums">{formatRupiah(l.total)}</span>
                    </li>
                  ))}
                </ul>
                <div className="till-pad flex-none pb-2.5 max-lg:sticky max-lg:bottom-0 max-lg:bg-[color:var(--till-front)]">
                  {needsPin && (
                    <label className="block pb-4 pt-3">
                      <span
                        role={pinError ? "alert" : undefined}
                        className={`mb-2 flex items-start gap-2 font-semibold leading-snug ${pinError ? "text-[14px]" : "text-[15px]"} ${showPinError || pinError ? "text-[color:var(--bad)]" : ""}`}
                      >
                        <IconLock className="mt-0.5 h-4 w-4 shrink-0" />
                        {pinError ?? t("PIN pemilik / manajer untuk diskon", "Owner / manager PIN for discount")}
                      </span>
                      <input
                        ref={managerPinRef}
                        type="password"
                        inputMode="numeric"
                        autoComplete="off"
                        value={managerPin}
                        onChange={(e) => {
                          typePay({ managerPin: e.target.value.replace(/[^0-9]/g, "").slice(0, 6) });
                          setPinError(null);
                        }}
                        className="till-field !min-h-[3.625rem] !text-[20px] !font-bold tracking-[0.3em] placeholder:!text-[16px] placeholder:tracking-normal"
                        placeholder={t("Ketuk untuk mengisi PIN", "Tap to enter PIN")}
                        aria-required="true"
                        aria-invalid={showPinError || !!pinError || undefined}
                      />
                    </label>
                  )}
                  <div className="till-line pt-3" />
                  {quote && (Number(quote.subtotal) !== Number(quote.total) || pointsAmount > 0) && (
                    <dl className="mb-1.5 space-y-0.5">
                      <Figure label="Subtotal" value={formatRupiah(quote.subtotal)} />
                      {Number(quote.discount_total) > 0 && <Figure label={t("Diskon", "Discount")} value={`−${formatRupiah(quote.discount_total)}`} tone="good" />}
                      {Number(quote.promo_total) > 0 && (
                        <Figure label={`Promo${quote.promos.length ? ` · ${quote.promos.map((p) => p.name).join(", ")}` : ""}`} value={`−${formatRupiah(quote.promo_total)}`} tone="good" />
                      )}
                      {Number(quote.voucher_total) > 0 && <Figure label={`Voucher ${quote.voucher_code ?? ""}`} value={`−${formatRupiah(quote.voucher_total)}`} tone="good" />}
                      {Number(quote.service_charge) > 0 && <Figure label="Service" value={formatRupiah(quote.service_charge)} />}
                      {Number(quote.delivery_fee) > 0 && <Figure label={t("Ongkos kirim", "Delivery fee")} value={formatRupiah(quote.delivery_fee)} />}
                      {Number(quote.tax_total) > 0 && <Figure label={taxLineLabel(quote.tax_label, quote.tax_rate, quote.tax_inclusive, lang)} value={formatRupiah(quote.tax_total)} />}
                      {Number(quote.rounding) !== 0 && <Figure label={t("Pembulatan", "Rounding")} value={formatRupiah(quote.rounding)} />}
                      {pointsAmount > 0 && <Figure label={t("Poin dipakai", "Points redeemed")} value={`−${formatRupiah(pointsAmount)}`} tone="good" />}
                    </dl>
                  )}
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-[17px] font-bold">
                      {t("Total tagihan", "Amount due")}
                      {totalSavings > 0 && (
                        <span className="block text-[14px] font-semibold tabular-nums text-[color:var(--good)]">
                          {t("Hemat", "Saved")} {formatRupiah(totalSavings)}
                        </span>
                      )}
                      {dueMoved && <span className="block text-[14px] font-semibold tabular-nums text-[color:var(--warn)]">{t(`tadi ${formatRupiah(wasDue)}`, `was ${formatRupiah(wasDue)}`)}</span>}
                    </span>
                    {totalKnown ? (
                      <span className={`text-[30px] font-bold leading-[1.2] tabular-nums tracking-[-0.03em] min-[1200px]:text-[32px] ${quoting ? "opacity-60" : ""}`}>{formatRupiah(moneyDue)}</span>
                    ) : (
                      <span className="ink-soft text-[24px] font-semibold leading-[36px] min-[1200px]:leading-[38.4px]">{waiting}</span>
                    )}
                  </div>
                  <FreeOutNote rows={quote?.bonus_out} className="mt-2" />
                  {notaMoved && (
                    <p role="status" className="till-notice mt-2">
                      {t(`Nota di meja ${formatRupiah(nota!)}. Beda karena: ${notaMoved}.`, `The table's bill says ${formatRupiah(nota!)}. Changed by: ${notaMoved}.`)}
                    </p>
                  )}
                  {(cutOff ? !payError : syncNote) && (
                    <p role="status" className="till-notice mt-2" data-tone="warn">
                      {cutOff
                        ? t(
                            "Pembayaran tadi terputus, belum pasti masuk. Tekan Terima lagi. Tidak akan tercatat dua kali.",
                            "The last payment was cut off and may have gone through. Tap Charge again. It will not be recorded twice."
                          )
                        : syncNote}
                    </p>
                  )}
                  {(payError ?? quoteError) && (
                    <p role="alert" className="till-notice mt-2" data-tone="bad">
                      {payError ?? quoteError}
                    </p>
                  )}
                  <button type="button" onClick={confirmPay} disabled={busy || stockBlocks || (!totalKnown && !cutOff)} aria-disabled={!!payMissing || undefined} className="till-btn till-btn-lg mt-2.5 w-full" data-tone="primary">
                    {busy ? t("Memproses…", "Processing…") : totalKnown && !shownShort ? `${t("Terima", "Charge")} ${formatRupiah(moneyDue)}` : t("Terima", "Charge")}
                  </button>
                  <Hint missing={payMissing} blocked={showPayHintError} />
                </div>
              </aside>
            </div>
          </Arriving>
        );
      })()}

      {shiftSheet && (() => {
        const isOpenMode = shiftSheet === "open";
        const closedAlready = !isOpenMode && shift === null; // the server says so
        const expected = Number(shift?.expected_cash ?? 0);
        const counted = shiftAmount === "" ? null : Number(shiftAmount);
        const liveVariance = counted !== null && shift ? shownVariance(counted - expected) : null;
        return (
          <Sheet
            title={isOpenMode ? t("Buka shift", "Open shift") : t("Tutup shift", "Close shift")}
            sub={isOpenMode ? t("Hitung modal awal yang ada di laci kasir.", "Count the opening cash float in the drawer.") : [businessName, staffName, shift && openedText(shift)].filter(Boolean).join(" · ")}
            onClose={() => !busy && setShiftSheet(null)}
            footer={
              <>
                <div className="flex gap-3">
                  <button type="button" onClick={() => setShiftSheet(null)} className="till-btn till-btn-lg min-w-[7.5rem]">
                    {t("Batal", "Cancel")}
                  </button>
                  <button type="button" onClick={submitShift} disabled={busy} aria-disabled={!!shiftMissing || undefined} className="till-btn till-btn-lg flex-1" data-tone="primary">
                    {isOpenMode
                      ? t("Buka shift", "Open shift")
                      : openOrders.length > 0
                        ? t("Tetap tutup shift", "Close shift anyway")
                        : t("Tutup shift", "Close shift")}
                  </button>
                </div>
                <Hint missing={shiftMissing} blocked={shiftAttempted} />
              </>
            }
          >
            <SheetBody>
              {!isOpenMode && shift && (
                <>
                  {openOrders.length > 0 && (
                    <div className="till-notice mb-5" data-tone="warn" role="alert">
                      <p className="text-[16px] font-bold">
                        {isEn
                          ? `${openOrders.length} unpaid ${openOrders.length === 1 ? "order" : "orders"} still open`
                          : `Masih ada ${openOrders.length} pesanan belum dibayar`}
                      </p>
                      <p className="mt-1">
                        {openOrders
                          .slice(0, 4)
                          .map((o) => orderTitle(o, lang))
                          .join(", ")}
                        {openOrders.length > 4 ? `, +${openOrders.length - 4} ${t("lagi", "more")}` : ""}.{" "}
                        {t(
                          "Uangnya belum masuk laci. Pesanan ini tetap tersimpan dan terbawa ke shift berikutnya — pastikan memang belum dibayar sebelum menutup.",
                          "Their cash is not in the drawer yet. They stay open into the next shift — confirm they are genuinely unpaid before closing."
                        )}
                      </p>
                    </div>
                  )}
                  <dl className="space-y-2.5">
                    <Figure label={t("Modal awal", "Opening float")} value={formatRupiah(shift.opening_float)} />
                    <Figure label={t("Penjualan tunai", "Cash sales")} value={`+ ${formatRupiah(shift.cash_sales)}`} />
                    {Number(shift.cash_refunds) > 0 && <Figure label={t("Refund tunai", "Cash refunds")} value={`− ${formatRupiah(shift.cash_refunds)}`} />}
                    {Number(shift.cash_in) > 0 && <Figure label={t("Kas masuk", "Cash in")} value={`+ ${formatRupiah(shift.cash_in)}`} />}
                    {Number(shift.cash_out) > 0 && <Figure label={t("Kas keluar", "Cash out")} value={`− ${formatRupiah(shift.cash_out)}`} />}
                    <div className="till-line pt-1" />
                    <Figure strong label={t("Kas seharusnya", "Expected cash")} value={formatRupiah(expected)} />
                  </dl>
                </>
              )}

              <label htmlFor="shift-amount" className={`mb-2 block text-[16px] font-semibold ${isOpenMode ? "" : "mt-6"}`}>
                {isOpenMode ? t("Modal awal di laci", "Opening drawer float") : t("Uang dihitung di laci", "Cash counted in drawer")}
              </label>
              <MoneyField
                big
                id="shift-amount"
                autoFocus
                value={shiftAmount}
                onValue={(v) => {
                  setShiftAmount(v);
                  setShiftAttempted(false);
                }}
                aria-required="true"
                invalid={shiftAttempted && shiftAmount === ""}
              />
              {isOpenMode && <FloatPresets value={shiftAmount} onPick={pickFloat} />}

              {!isOpenMode && liveVariance !== null && (
                <div className="till-notice mt-3 flex items-center justify-between !text-[16px] !font-bold tabular-nums" data-tone={liveVariance === 0 ? "good" : liveVariance < 0 ? "bad" : "warn"} role="status">
                  <span>
                    {liveVariance === 0 ? t("Selisih · Pas", "Variance · Exact") : liveVariance < 0 ? t("Selisih · Kurang", "Variance · Short") : t("Selisih · Lebih", "Variance · Over")}
                  </span>
                  <span>
                    {liveVariance > 0 ? "+" : ""}
                    {formatRupiah(liveVariance)}
                  </span>
                </div>
              )}

              {!isOpenMode && (
                <>
                  <div className={showCounter ? "sticky top-0 z-[1] mt-3 bg-[color:var(--surface)] pb-1" : "mt-3"}>
                    <button type="button" aria-expanded={showCounter} onClick={() => setShowCounter((v) => !v)} ref={counterRef} className="till-btn w-full scroll-mt-1 !justify-between">
                      <span>{t("Hitung per pecahan uang", "Count by banknote denomination")}</span>
                      <span className="flex items-center gap-2.5">
                        {showCounter && <span className="text-[18px] font-bold tabular-nums">{formatRupiah(shiftAmount || 0)}</span>}
                        <IconChevronDown className={`h-5 w-5 transition-transform duration-100 ${showCounter ? "rotate-180" : ""}`} />
                      </span>
                    </button>
                  </div>
                  {showCounter && (
                    <ul className="mt-1">
                      {IDR_NOTES.map((d) => {
                        const qty = noteCounts[d.value] ?? 0;
                        return (
                          <li key={d.value} className="flex items-center gap-2 border-b border-[color:var(--border)] py-2 min-[400px]:gap-3">
                            <span className="w-12 shrink-0 min-[400px]:w-14 text-[17px] font-bold tabular-nums">{isEn ? d.enLabel : d.idLabel}</span>
                            <div className="till-stepper">
                              <button type="button" onClick={() => updateNoteCount(d.value, qty - 1)} disabled={qty <= 0} aria-label={t(`Kurangi lembar ${d.idLabel}`, `Decrease ${d.enLabel} notes`)}>
                                <IconMinus className="h-5 w-5" />
                              </button>
                              <input
                                type="text"
                                inputMode="numeric"
                                value={qty === 0 ? "" : String(qty)}
                                placeholder="0"
                                onChange={(e) => updateNoteCount(d.value, Number(e.target.value.replace(/\D/g, "")))}
                                aria-label={t(`Jumlah lembar ${d.idLabel}`, `Count of ${d.enLabel} notes`)}
                                className="till-field !min-h-[2.5rem] !w-[3.75rem] !rounded-lg !px-1 text-center !text-[18px] !font-bold tabular-nums"
                              />
                              <button type="button" onClick={() => updateNoteCount(d.value, qty + 1)} aria-label={t(`Tambah lembar ${d.idLabel}`, `Increase ${d.enLabel} notes`)}>
                                <IconPlus className="h-5 w-5" />
                              </button>
                            </div>
                            <span className="ink-soft ml-auto whitespace-nowrap text-right text-[14px] font-semibold tabular-nums min-[400px]:text-[15px]">{qty > 0 ? formatRupiah(qty * d.value) : "—"}</span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <input
                    value={shiftNote}
                    onChange={(e) => setShiftNote(e.target.value)}
                    className="till-field mt-3"
                    placeholder={t("Catatan penutupan (opsional)", "Closing notes (optional)")}
                    aria-label={t("Catatan penutupan (opsional)", "Closing notes (optional)")}
                  />
                </>
              )}
              {(shiftError || closedAlready) && (
                <p className="till-notice mt-3" data-tone="bad" role="alert">
                  {[shiftError, closedAlready && t("Shift ini sudah ditutup. Tekan Batal. Kalau hitungannya salah, beri tahu pemilik.", "This shift is closed already. Tap Cancel. If the count is wrong, tell the owner.")]
                    .filter(Boolean)
                    .join(" ")}
                </p>
              )}
            </SheetBody>
          </Sheet>
        );
      })()}

      {shiftGate && (
        <Arriving className="till till-full till-fade z-[80]" role="dialog" aria-modal="true" aria-labelledby="shift-gate-title">
          <StepHeader businessName={businessName} title={t("Buka shift", "Open shift")} staffName={staffName} />
          <div className="till-scroll flex flex-1 flex-col items-center px-6 py-6">
            <div className="my-auto w-full max-w-[29rem]">
              <h2 id="shift-gate-title" className="text-[32px] font-bold leading-tight tracking-[-0.03em]">
                {t("Buka shift dulu", "Open shift first")}
              </h2>
              <p className="ink-soft mt-2 text-[17px] font-medium leading-relaxed">
                {t(
                  "Hitung uang di laci, lalu isi modal awalnya. Penjualan baru bisa diterima setelah shift dibuka.",
                  "Count the cash in the drawer and enter the opening float. Sales can only be taken once a shift is open."
                )}
              </p>
              <label className="mb-2 mt-6 block text-[16px] font-semibold" htmlFor="shift-gate-amount">
                {t("Modal awal di laci", "Opening drawer float")}
              </label>
              <MoneyField
                big
                id="shift-gate-amount"
                autoFocus
                value={shiftAmount}
                onValue={(v) => {
                  setShiftAmount(v);
                  setShiftAttempted(false);
                }}
                onKeyDown={(e) => e.key === "Enter" && void openShiftNow()}
                aria-required="true"
                invalid={shiftAttempted && shiftAmount === ""}
              />
              <FloatPresets value={shiftAmount} onPick={pickFloat} raised />
              {shiftError && (
                <p className="till-notice mt-3" data-tone="bad" role="alert">
                  {shiftError}
                </p>
              )}
              <button type="button" onClick={() => void openShiftNow()} disabled={busy} aria-disabled={shiftAmount === "" || undefined} className="till-btn till-btn-lg mt-6 w-full" data-tone="primary">
                {busy ? t("Membuka…", "Opening…") : t("Buka shift", "Open shift")}
              </button>
              <Hint missing={shiftAmount === "" ? t("Isi modal awal — tulis 0 kalau laci kosong", "Enter opening float — type 0 if drawer is empty") : null} blocked={shiftAttempted} />
              <button type="button" onClick={onLock} className="till-text mx-auto mt-2 !flex gap-2">
                <IconLock className="h-[18px] w-[18px]" /> {t(`Bukan ${staffName}? Kunci kasir`, `Not ${staffName}? Lock POS`)}
              </button>
            </div>
          </div>
        </Arriving>
      )}

      {shiftResult && (() => {
        const v = shownVariance(Number(shiftResult.variance ?? 0));
        const exact = v === 0;
        const short = v < 0;
        const tone = exact ? "good" : short ? "bad" : "warn";
        return (
          <Sheet
            title={t("Shift ditutup", "Shift closed")}
            sub={`${shiftResult.staff_name} · ${openedText(shiftResult)}`}
            onClose={() => setShiftResult(null)}
            footer={
              <button type="button" onClick={() => setShiftResult(null)} className="till-btn till-btn-lg mb-7 w-full" data-tone="primary">
                {t("Oke", "OK")}
              </button>
            }
          >
            <SheetBody>
              <div className="till-notice !px-5 !py-5" data-tone={tone}>
                <p className="text-[17px] font-bold">
                  {t("Selisih kas", "Cash variance")} · {exact ? t("Pas", "Exact") : short ? t("Kurang", "Short") : t("Lebih", "Over")}
                </p>
                <p className="till-figure mt-3 text-[40px]">
                  {v > 0 ? "+" : ""}
                  {formatRupiah(v)}
                </p>
              </div>
              <dl className="mt-6 space-y-2.5">
                <Figure label={t("Kas seharusnya", "Expected cash")} value={formatRupiah(shiftResult.expected_cash ?? 0)} />
                <Figure label={t("Uang dihitung", "Counted cash")} value={formatRupiah(shiftResult.counted_cash ?? 0)} />
              </dl>
            </SheetBody>
          </Sheet>
        );
      })()}

      {cashSheet && (
        <Sheet
          title={t("Kas masuk / keluar", "Cash in / out")}
          sub={t("Uang laci di luar penjualan. Semua masuk pembukuan.", "Drawer cash outside sales. Every entry posts to the ledger.")}
          onClose={() => !busy && setCashSheet(false)}
          footer={
            <>
              <div className="flex gap-3">
                <button type="button" onClick={() => setCashSheet(false)} className="till-btn till-btn-lg min-w-[7.5rem]">
                  {t("Batal", "Cancel")}
                </button>
                <button type="button" onClick={submitCash} disabled={busy} aria-disabled={!!cashMissing || undefined} className="till-btn till-btn-lg flex-1" data-tone="primary">
                  {t("Catat", "Record")}
                </button>
              </div>
              <Hint missing={cashMissing} blocked={cashAttempted} />
            </>
          }
        >
          <SheetBody>
            <div className="grid grid-cols-2 gap-2.5">
              {(
                [
                  ["petty_cash", t("Kas keluar", "Petty cash out"), "out"],
                  ["cash_in", t("Kas masuk", "Cash in"), "in"],
                  ["supplier_payment", t("Bayar supplier", "Pay supplier"), "out"],
                  ["bank_drop", t("Setor ke bank", "Bank drop"), "out"],
                ] as [CashKind, string, "in" | "out"][]
              ).map(([kind, text, dir]) => (
                <button key={kind} type="button" onClick={() => setCashKind(kind)} aria-pressed={cashKind === kind} className="till-opt">
                  <span className="flex min-w-0 items-center gap-2">
                    {dir === "in" ? <IconArrowDown className="h-[18px] w-[18px] shrink-0" /> : <IconArrowUp className="h-[18px] w-[18px] shrink-0" />}
                    <span>
                      {text}
                      {kind === "petty_cash" && !isEn && <span className="ink-soft mt-0.5 block text-[14px] font-medium">beli kecil</span>}
                    </span>
                  </span>
                  {cashKind === kind && <Tick />}
                </button>
              ))}
            </div>
            <label className="mb-2 mt-6 block text-[16px] font-semibold" htmlFor="cash-amount">
              {t("Jumlah (Rp)", "Amount (Rp)")}
            </label>
            <MoneyField big id="cash-amount" autoFocus value={cashInput} onValue={setCashInput} aria-required="true" invalid={cashAttempted && !(Number(cashInput || 0) > 0)} />
            <label className="mb-2 mt-5 block text-[16px] font-semibold" htmlFor="cash-reason">
              {t("Keterangan", "Reason")}
            </label>
            <input
              id="cash-reason"
              ref={cashReasonRef}
              value={cashReason}
              onChange={(e) => setCashReason(e.target.value)}
              className="till-field"
              placeholder={cashKind === "petty_cash" ? t("Beli apa? (mis. es batu)", "What was bought? (e.g. ice cubes)") : t("Alasan", "Reason")}
              aria-required="true"
              aria-invalid={(cashAttempted && !cashReason.trim()) || undefined}
            />
            {cashKind === "petty_cash" && (
              <div className="mt-3 flex gap-2" role="group" aria-label={t("Kategori", "Category")}>
                {(
                  [
                    ["bahan baku", t("Bahan baku", "Ingredients")],
                    ["operasional", t("Operasional", "Operations")],
                    ["lainnya", t("Lainnya", "Other")],
                  ] as const
                ).map(([cat, text]) => (
                  <button key={cat} type="button" onClick={() => setCashCategory(cat)} aria-pressed={cashCategory === cat} className="till-btn flex-auto">
                    {text}
                  </button>
                ))}
              </div>
            )}
            {cashKind === "supplier_payment" && (
              <Select
                variant="field"
                className="mt-3"
                placeholder={t("Pilih supplier…", "Select supplier…")}
                ariaLabel="Supplier"
                options={suppliers.map((sp) => ({ value: sp.id, label: sp.name }))}
                value={cashSupplier}
                onChange={setCashSupplier}
              />
            )}
            {cashError && (
              <p className="till-notice mt-3" data-tone="bad" role="alert">
                {cashError}
              </p>
            )}
          </SheetBody>
        </Sheet>
      )}

      {voiding && (
        <Sheet
          z={60}
          title={`${t("Batalkan", "Void")} ${voiding.title}`}
          sub={t(
            "Sudah dikirim. Bar/dapur menerima slip BATAL dengan alasan di bawah; tagihan berkurang.",
            "Already sent. Bar/kitchen gets a VOID slip with the reason below; the bill updates."
          )}
          onClose={() => !busy && setVoiding(null)}
          footer={
            <>
              <div className="flex gap-3">
                <button type="button" onClick={() => setVoiding(null)} disabled={busy} className="till-btn till-btn-lg min-w-[7.5rem]">
                  {t("Kembali", "Back")}
                </button>
                <button type="button" onClick={() => void submitVoid()} disabled={busy || dirty} aria-disabled={!voiding.reason.trim() || undefined} className="till-btn till-btn-lg flex-1" data-tone="danger">
                  {t(`Batalkan ${voiding.qty} item`, `Void ${voiding.qty} ${voiding.qty === 1 ? "item" : "items"}`)}
                </button>
              </div>
              <Hint
                blocked={!!voiding.error}
                missing={!voiding.reason.trim() ? t("Tulis alasannya", "Enter a reason") : dirty ? t("Simpan atau kirim perubahan lain dulu", "Save or send other changes first") : null}
              />
            </>
          }
        >
          <SheetBody>
            {voiding.max > 1 && (
              <div className="mb-6 flex items-center justify-between">
                <span className="text-[16px] font-semibold">{t("Jumlah dibatalkan", "Quantity to void")}</span>
                <Stepper
                  qty={voiding.qty}
                  max={voiding.max}
                  onChange={(d) => setVoiding({ ...voiding, qty: Math.min(voiding.max, Math.max(1, voiding.qty + d)) })}
                  label={t("Jumlah dibatalkan", "Quantity to void")}
                  less={t("Kurangi", "Decrease")}
                  more={t("Tambah", "Increase")}
                />
              </div>
            )}
            <label className="mb-2 block text-[16px] font-semibold" htmlFor="void-reason">
              {t("Alasan", "Reason")}
            </label>
            <input
              id="void-reason"
              ref={voidReasonRef}
              autoFocus
              value={voiding.reason}
              onChange={(e) => setVoiding({ ...voiding, reason: e.target.value.slice(0, 200), error: null })}
              className="till-field !h-14"
              placeholder={t("mis. tamu tidak jadi", "e.g. guest cancelled")}
              aria-required="true"
              aria-invalid={Boolean(voiding.error && !voiding.reason.trim()) || undefined}
            />
            <div className="mt-3 flex flex-wrap gap-2">
              {(isEn ? ["Wrong size", "Guest cancelled", "Wrong item"] : ["Salah ukuran", "Tamu tidak jadi", "Salah pesan"]).map((r) => (
                <button key={r} type="button" aria-pressed={voiding.reason === r} onClick={() => setVoiding({ ...voiding, reason: r, error: null })} className="till-btn">
                  {r}
                </button>
              ))}
            </div>
            {voiding.error && (
              <p className="till-notice mt-4" data-tone="bad" role="alert">
                {voiding.error}
              </p>
            )}
          </SheetBody>
        </Sheet>
      )}

      {discarding && (
        <Sheet
          z={60}
          title={ctx.kind === "open" ? t("Tutup tanpa menyimpan?", "Close without saving?") : t("Kosongkan pesanan?", "Clear this order?")}
          sub={ctx.kind === "open" ? t(`Perubahan di ${ctx.title} belum disimpan.`, `Changes to ${ctx.title} are not saved.`) : t("Semua item ini hilang dari layar kasir.", "All these items go off the till.")}
          onClose={() => setDiscarding(false)}
          footer={
            <div className="flex gap-3 pb-7">
              <button type="button" onClick={() => setDiscarding(false)} className="till-btn till-btn-lg min-w-[7.5rem]">
                {t("Kembali", "Back")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setDiscarding(false);
                  if (ctx.kind === "open") resetOrder();
                  else void closePanelWork(true);
                }}
                className="till-btn till-btn-lg flex-1"
                data-tone="danger"
              >
                {ctx.kind === "open" ? t("Tutup tanpa menyimpan", "Close without saving") : t("Kosongkan", "Clear")}
              </button>
            </div>
          }
        >
          <SheetBody>
            {cart.length > 0 && <ItemList title={sentLines.length ? t("Belum dikirim", "Not sent yet") : t("Isi pesanan sekarang", "Order as it is now")} rows={panelLines} />}
          </SheetBody>
        </Sheet>
      )}

      {asksOldShift && isOldShift(shift) && (
        <Sheet
          z={60}
          title={t("Shift ini dari hari lain", "This shift is from another day")}
          sub={`${shift.staff_name} · ${openedText(shift)}`}
          onClose={() => setAskOldShift(false)}
          footer={
            <div className="flex gap-3 pb-7">
              <button
                type="button"
                onClick={() => {
                  goOn(shift.id);
                  setAskOldShift(false);
                }}
                className="till-btn till-btn-lg min-w-[7.5rem]"
              >
                {t("Lanjut saja", "Continue")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAskOldShift(false);
                  openShiftSheet("close");
                }}
                className="till-btn till-btn-lg flex-1"
                data-tone="primary"
              >
                {t("Tutup shift itu", "Close that shift")}
              </button>
            </div>
          }
        >
          <SheetBody className="!pt-5">
            {/* It can come right after a payment: the change to hand back stays readable. */}
            {flash && <div className="mb-5">{strip}</div>}
            <p className="till-notice" data-tone="warn">
              {t(
                "Shift itu belum pernah ditutup. Kalau lanjut, penjualan sekarang masuk ke shift itu, bukan ke hari ini.",
                "That shift was never closed. If you continue, sales from now on go into that shift, not into today's."
              )}
            </p>
            <p className="mt-4 text-[17px] font-medium leading-relaxed">
              {t("Tutup dulu: hitung uang di laci. Sesudah itu buka shift baru.", "Close it first: count the cash in the drawer. Then open a new shift.")}
            </p>
            <dl className="mt-5">
              <Figure strong label={t("Kas seharusnya", "Expected cash")} value={formatRupiah(shift.expected_cash ?? shift.opening_float)} />
            </dl>
          </SheetBody>
        </Sheet>
      )}

      {askKept && kept && (
        <Sheet
          z={60}
          title={t("Ada pesanan yang belum selesai", "There is an unfinished order")}
          sub={[
            kept.seen ? orderTitle(kept.seen, lang) : kept.tableLabel && kept.orderType === "dine_in" ? tableName(kept.tableLabel, lang) : null,
            t(`diketik ${kept.staffName}`, `typed by ${kept.staffName}`),
            clockTime(kept.at, lang),
            // Somebody else has a shift of their own, which says nothing about this one.
            kept.staffId === staffId && kept.shiftId !== shiftId ? t("shift sebelumnya", "previous shift") : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          onClose={() => !busy && restoreKept(kept)}
          footer={
            <div className="flex gap-3 pb-7">
              <button
                type="button"
                onClick={() => void dropKept(kept)}
                disabled={busy}
                className="till-btn till-btn-lg min-w-[7.5rem]"
                data-tone="bad"
              >
                {t("Buang", "Discard")}
              </button>
              <button type="button" onClick={() => restoreKept(kept)} disabled={busy} className="till-btn till-btn-lg flex-1" data-tone="primary">
                {t("Lanjutkan pesanan", "Continue order")}
              </button>
            </div>
          }
        >
          <SheetBody>
            {keptError ? (
              <p role="alert" className="till-notice mb-5" data-tone="bad">
                {keptError}
              </p>
            ) : kept.unsure ? (
              <p role="status" className="till-notice mb-5" data-tone="warn">
                {kept.unsure === "pay"
                  ? t("Pembayarannya tadi terputus, belum pasti masuk.", "Its payment was cut off and may have gone through.")
                  : t("Kirimannya tadi terputus, belum pasti masuk.", "Saving it was cut off, and it may have gone through.")}
              </p>
            ) : null}
            {kept.cart.length > 0 ? (
              <ItemList title={kept.seen ? t("Belum dikirim", "Not sent yet") : t("Isinya", "Items")} rows={kept.cart.map((l) => ({ uid: l.uid, qty: l.qty, title: l.name, notes: l.notes }))} />
            ) : kept.seen ? (
              <ItemList title={t("Isinya", "Items")} rows={kept.seen.lines.map((l, i) => ({ uid: l.uid ?? `s${i}`, qty: Number(l.quantity), title: l.size ? `${l.name} · ${l.size}` : l.name, notes: l.notes ?? "" }))} />
            ) : null}
          </SheetBody>
        </Sheet>
      )}

      {pinAsk && (
        <Sheet
          z={60}
          title={t("PIN untuk diskon", "PIN for the discount")}
          sub={t("Minta pemilik atau manajer mengisi PIN, lalu dikirim.", "Ask the owner or manager for their PIN, then it is sent.")}
          onClose={() => !busy && !busyId && setPinAsk(null)}
          footer={
            <>
              <div className="flex gap-3">
                <button type="button" onClick={() => setPinAsk(null)} disabled={busy || !!busyId} className="till-btn till-btn-lg min-w-[7.5rem]">
                  {t("Kembali", "Back")}
                </button>
                <button type="button" onClick={submitPin} disabled={busy || !!busyId} aria-disabled={pinAsk.pin.length < 4 || undefined} className="till-btn till-btn-lg flex-1" data-tone="primary">
                  {busy || busyId ? t("Mengirim…", "Sending…") : t("Kirim ke dapur/bar", "Send to bar/kitchen")}
                </button>
              </div>
              <Hint missing={pinAsk.pin.length < 4 ? t("Isi PIN pemilik atau manajer", "Enter the owner or manager PIN") : null} blocked={pinAsk.tried} />
            </>
          }
        >
          <SheetBody>
            <p className="mb-4 break-words text-[17px] font-bold leading-snug">{pinFor(pinAsk.order)}</p>
            <label className="mb-2 block text-[16px] font-semibold" htmlFor="send-pin">
              {t("PIN pemilik / manajer", "Owner / manager PIN")}
            </label>
            <input
              id="send-pin"
              autoFocus
              type="password"
              inputMode="numeric"
              autoComplete="off"
              value={pinAsk.pin}
              onChange={(e) => setPinAsk({ ...pinAsk, pin: e.target.value.replace(/[^0-9]/g, "").slice(0, 6), error: null })}
              onKeyDown={(e) => e.key === "Enter" && submitPin()}
              className="till-field !min-h-[3.625rem] !text-[20px] !font-bold tracking-[0.3em]"
              aria-required="true"
              aria-invalid={(pinAsk.tried && pinAsk.pin.length < 4) || !!pinAsk.error || undefined}
            />
            {pinAsk.error && (
              <p role="alert" className="till-notice mt-3" data-tone="bad">
                {pinAsk.error}
              </p>
            )}
          </SheetBody>
        </Sheet>
      )}

      {conflict && (
        <Sheet
          z={60}
          title={t("Meja ini sudah punya tagihan", "This table already has a bill")}
          sub={conflict.message}
          onClose={() => setConflict(null)}
          footer={
            <div className="space-y-3 pb-7">
              <button type="button" onClick={() => void joinExistingBill()} className="till-btn till-btn-lg w-full" data-tone="primary">
                {ctx.kind === "new" && cart.length
                  ? t(`Tambahkan ${count} item ke tagihan itu`, `Add ${count} ${count === 1 ? "item" : "items"} to that bill`)
                  : t("Buka tagihan itu", "Open that bill")}
              </button>
              <button type="button" onClick={() => setConflict(null)} className="till-btn till-btn-lg w-full">
                {t("Ganti nomor meja", "Change table number")}
              </button>
            </div>
          }
        >
          <SheetBody>{null}</SheetBody>
        </Sheet>
      )}

      {moving && (
        <Sheet
          z={60}
          title={moving.to ? t(`Pindah ke ${tableName(moving.to, lang)}?`, `Move to ${tableName(moving.to, lang)}?`) : t("Nomor mejanya kosong", "The table number is empty")}
          sub={
            (moving.was
              ? t(`${moving.label} masih di ${tableName(moving.was, lang)}.`, `${moving.label} is still at ${tableName(moving.was, lang)}.`)
              : t(`${moving.label} masih tanpa meja.`, `${moving.label} has no table yet.`)) + (moving.to ? t(" Meja baru belum disimpan.", " The new table is not saved yet.") : "")
          }
          onClose={() => moving.answer(null)}
          footer={
            <div className="space-y-3 pb-7">
              {moving.to && (
                <button type="button" onClick={() => moving.answer("move")} className="till-btn till-btn-lg w-full" data-tone="primary">
                  {t(`Ya, pindah ke ${tableName(moving.to, lang)}`, `Yes, move to ${tableName(moving.to, lang)}`)}
                </button>
              )}
              <button type="button" onClick={() => moving.answer("stay")} className="till-btn till-btn-lg w-full" data-tone={moving.to ? undefined : "primary"}>
                {moving.was ? t(`Tetap di ${tableName(moving.was, lang)}`, `Stay at ${tableName(moving.was, lang)}`) : t("Tetap tanpa meja", "Leave it without a table")}
              </button>
              <button type="button" onClick={() => moving.answer(null)} className="till-btn till-btn-lg w-full">
                {moving.to ? t("Ganti nomor meja", "Change table number") : t("Isi nomor meja", "Enter table number")}
              </button>
            </div>
          }
        >
          <SheetBody>{null}</SheetBody>
        </Sheet>
      )}

      {receiptAsk && (
        <ReceiptChoiceSheet
          orderId={receiptAsk.id}
          token={token}
          title={receiptAsk.title}
          amount={receiptAsk.amount}
          change={receiptAsk.change}
          points={receiptAsk.points}
          slips={receiptAsk.slips}
          whatsappLive={!!config?.whatsapp_receipts}
          businessName={businessName}
          staffName={staffName}
          onDone={(message) => {
            setReceiptAsk(null);
            if (message) showToast(message);
            void printQueue.load();
          }}
        />
      )}

      {printSheet && (
        <PrintQueueSheet token={token} queue={printQueue} dayStart={config?.day_start_hour} onClose={() => setPrintSheet(false)} onBrowserPrint={setBrowserJob} onPreview={setPreviewJob} />
      )}
      {previewJob && <BrowserPrintSheet jobId={previewJob} token={token} previewOnly onDone={() => setPreviewJob(null)} />}
      {browserJob && (
        <BrowserPrintSheet
          jobId={browserJob}
          token={token}
          onDone={() => {
            setBrowserJob(null);
            void printQueue.load();
            void loadActive();
          }}
        />
      )}
    </div>
  );
}

/** What a question is about, item by item. */
function ItemList({ title, rows }: { title: string; rows: { uid: string; qty: number; title: string; notes: string }[] }) {
  return (
    <>
      <p className="border-b border-[color:var(--border)] pb-2 text-[15px] font-semibold">{title}</p>
      <ul>
        {rows.map((l) => (
          <li key={l.uid} className="flex gap-3 border-b border-[color:var(--border)] py-3 text-[17px] font-semibold leading-snug last:border-b-0">
            <span className="w-7 shrink-0 tabular-nums">{l.qty}×</span>
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {l.title}
              {l.notes && <span className="block text-[14px] font-semibold text-[color:var(--ink)]">“{l.notes}”</span>}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function FloatPresets({ value, onPick, raised = false }: { value: string; onPick: (v: number) => void; raised?: boolean }) {
  const { lang, t } = useLang();
  return (
    <div className="mt-3 grid grid-cols-2 gap-2 min-[420px]:grid-cols-4" role="group" aria-label={t("Pilihan cepat modal awal", "Quick opening float")}>
      {[0, 100000, 300000, 500000].map((v) => (
        <button key={v} type="button" aria-pressed={value === String(v)} onClick={() => onPick(v)} className={`till-btn whitespace-nowrap !px-1 !text-[14px] tabular-nums ${raised ? "[&:not([aria-pressed=true])]:!bg-[color:var(--till-raise)]" : ""}`}>
          {v === 0 ? "Rp 0" : formatRupiah(v, lang)}
        </button>
      ))}
    </div>
  );
}
