"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, POS_TOKEN_KEY } from "@/lib/api";
import { Select } from "@/components/Select";
import { FormHint, missingText } from "@/components/FormHint";
import { PosProductPicker } from "@/components/pos/PosProductPicker";
import { IconArrowDown, IconArrowUp, IconCheck, IconChevronDown, IconChevronRight, IconClose, IconLock, IconNote, IconPrinter, IconSearch, IconTag, IconWallet } from "@/components/icons";
import { ThemeToggle } from "@/components/ThemeToggle";
import { formatQty, formatRupiah, initials } from "@/lib/format";
import { translateApiError, useLang, type Lang } from "@/lib/i18n";
import { SlideIndicator } from "@/components/motion";
import { BrandMark, MoneyInput } from "@/components/ui";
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
  groupByCategory,
  needsSending,
  newRef,
  orderHeading,
  orderLabel,
  paymentLabel,
  printKindLabel,
  serviceLabel,
  taxLineLabel,
  type ActiveLine,
  type ActiveOrder,
  type PosItem,
} from "@/lib/pos";
import { OrderPanel, type PanelContext, type SentPanelLine } from "@/components/pos/OrderPanel";
import { ActiveOrders, type ActiveActions } from "@/components/pos/ActiveOrders";
import { TransactionsView } from "@/components/pos/Receipts";
import { ReceiptChoiceSheet } from "@/components/pos/ReceiptChoice";
import { changeBreakdown, IDR_NOTES, quickCashOptions, quickCashStyle } from "@/components/pos/posMoney";
import { itemNoteKind, quickNotesFor, toggleQuickNote } from "@/components/pos/posNotes";
import {
  BrowserPrintSheet,
  printerLabel,
  printStatusMeta,
  PrintJobActions,
  PrintQueueSheet,
  usePrintQueue,
  type PrintJob,
} from "@/components/pos/PrintQueue";

type Item = PosItem;

// A cart line is an item at one size with its chosen modifiers and a
// preparation note; lines merge only when all of them match (svc-1). On an open
// order it keeps the server's uid, and says if a guest added it (bill-1/2).
type CartLine = {
  uid: string;
  item: Item;
  variant: Variant | null;
  modifiers: Modifier[];
  qty: number;
  discount: number;
  notes: string;
  serverUid?: string | null;
  guest?: string | null;
};

type OrderResult = {
  id: string;
  total: string;
  points_earned: number;
  lines: { item_name: string; quantity: string }[];
  payments: { method: string; amount: string; tendered?: string | null }[];
  parent_number: string | null;
  order_no: string;
  batch_no: number;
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
};

// till-9: "app" — an ojol order the customer already paid in GoFood/Grab/Shopee.
type PayMode = "cash" | "qris" | "split" | "app";
type PosConfig = { require_shift: boolean; receipt_mode: "always" | "ask"; whatsapp_receipts: boolean; language_preference?: string };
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

/** What the order panel is working on. `open` carries the server revision it
 *  was loaded at and a fingerprint of that version, so "ada perubahan" is true
 *  exactly when saving would change something. On a table's bill the panel
 *  edits only the unsent lines; the sent ones are shown, locked (bill-3). */
type Ctx =
  | { kind: "new" }
  | { kind: "open"; id: string; rev: number; title: string; source: "pos" | "menu"; baseline: string };

type View = "new" | "active" | "history";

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
const cartBody = (cart: CartLine[]) =>
  cart.map((l) => ({
    item_id: l.item.id,
    variant_id: l.variant?.id ?? null,
    modifier_ids: l.modifiers.map((m) => m.id),
    quantity: l.qty,
    notes: l.notes || null,
    ...(l.serverUid ? { uid: l.serverUid } : {}),
  }));
const sentBody = (lines: ActiveLine[]) =>
  lines
    .filter((l) => l.item_id)
    .map((l) => ({ item_id: l.item_id, variant_id: l.variant_id, modifier_ids: l.modifier_ids, quantity: Number(l.quantity), notes: l.notes }));
const titleOf = (o: ActiveOrder, lang: Lang) => {
  const h = orderHeading(o, lang);
  if (lang === "en") {
    return h.sub ? `${h.main === `ORDER ${o.order_no}` ? `Order ${o.order_no}` : `${h.main.replace("TABLE", "Table")} · ${h.sub}`}` : `Order ${o.order_no}`;
  }
  return h.sub ? `${h.main === `PESANAN ${o.order_no}` ? `Pesanan ${o.order_no}` : `${h.main.replace("MEJA", "Meja")} · ${h.sub}`}` : `Pesanan ${o.order_no}`;
};
const fingerprint = (cart: CartLine[], orderType: string, guest: string, table: string) =>
  JSON.stringify([cart.map(lineKey).map((k, i) => `${k}×${cart[i].qty}`).sort(), orderType, guest.trim(), table.trim()]);

let lineSeq = 0;
// till-9: the till offers three. "pickup" is shown as Ojol (an online-delivery
// app's driver collects it); the café's own delivery is not offered here.
const NEW_TYPES = ["dine_in", "takeaway", "pickup"];
const HELD_TYPES = NEW_TYPES;

export function SellScreen({
  posToken,
  pairingToken,
  staffName,
  businessName,
  onLock,
}: {
  posToken: string | null;
  pairingToken: string;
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
  const loadItems = useCallback(() => {
    api<Item[]>("/pos/items", { token })
      .then((rows) => {
        setItems(rows);
        setItemsError(null);
      })
      .catch((e: unknown) => setItemsError(e instanceof ApiError ? e.detail : t("Menu tidak bisa dimuat — periksa koneksi.", "Could not load menu — check connection.")));
  }, [token, t]);
  useEffect(loadItems, [loadItems]);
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

  // ── The order being built ───────────────────────────────────────────────
  const [ctx, setCtx] = useState<Ctx>({ kind: "new" });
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
  const [toast, setToast] = useState<string | null>(null);
  const holdRef = useRef(newRef());
  const payRef = useRef(newRef());

  const stockCap = (item: Item) =>
    item.made_to_order ? 999 : Number(item.current_stock) - sentLines.filter((l) => l.item_id === item.id).reduce((n, l) => n + Number(l.quantity), 0);
  const dirty = ctx.kind === "open" && fingerprint(cart, orderType, guestName, tableLabel) !== ctx.baseline;
  const hasWork = cart.length > 0 && (ctx.kind !== "open" || dirty);
  const tableBill = orderType === "dine_in";

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast((t) => (t === message ? null : t)), 2800);
  }, []);

  function resetOrder() {
    setCart([]);
    setSentLines([]);
    setCtx({ kind: "new" });
    setOrderType("");
    setGuestName("");
    setTableLabel("");
    setExternalRef("");
    setPanelError(null);
    setBillDiscount("");
    setVoucherCode("");
    setManagerPin("");
    setCustomer(null);
    setUsePoints(false);
    setDeliveryAddress("");
    setDeliveryPhone("");
    holdRef.current = newRef();
    payRef.current = newRef();
  }

  function putInCart(item: Item, sel: Selection, replaceUid: string | null) {
    setPanelError(null);
    setCart((c) => {
      const base = replaceUid ? c.filter((l) => l.uid !== replaceUid) : c;
      const draft: CartLine = {
        uid: replaceUid ?? `l${++lineSeq}`,
        item,
        variant: selectedVariant(item, sel),
        modifiers: selectedModifiers(item, sel),
        qty: sel.qty,
        discount: replaceUid ? c.find((l) => l.uid === replaceUid)?.discount ?? 0 : 0,
        notes: sel.notes.trim(),
      };
      const key = lineKey(draft);
      const others = base.filter((l) => l.item.id === item.id && lineKey(l) !== key).reduce((s, l) => s + l.qty, 0);
      const room = Math.max(0, stockCap(item) - others);
      const existing = base.find((l) => lineKey(l) === key);
      if (existing) return base.map((l) => (l === existing ? { ...l, qty: Math.min(room, l.qty + draft.qty) } : l));
      const at = replaceUid ? c.findIndex((l) => l.uid === replaceUid) : -1;
      const next = { ...draft, qty: Math.min(room, draft.qty) };
      if (next.qty <= 0) return base;
      return at >= 0 ? [...base.slice(0, at), next, ...base.slice(at)] : [...base, next];
    });
  }

  function openProduct(item: Item) {
    if (isQuickAdd(item)) {
      putInCart(item, freshSelection(item), null);
      return;
    }
    setPicker({ item, editUid: null, initial: freshSelection(item) });
  }

  function changeQty(uid: string, delta: number) {
    setCart((c) =>
      c
        .map((l) => {
          if (l.uid !== uid) return l;
          const others = c.filter((o) => o.item.id === l.item.id && o.uid !== uid).reduce((s, o) => s + o.qty, 0);
          return { ...l, qty: Math.min(Math.max(0, stockCap(l.item) - others), l.qty + delta) };
        })
        .filter((l) => l.qty > 0)
    );
  }

  // ── Server pricing (M7-T4b): the panel never adds tax itself ──────────────
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [billDiscount, setBillDiscount] = useState("");
  const [voucherCode, setVoucherCode] = useState("");
  const [managerPin, setManagerPin] = useState("");
  const managerPinRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (cart.length === 0 && sentLines.length === 0) {
      setQuote(null);
      return;
    }
    setQuoting(true);
    const handle = setTimeout(() => {
      api<Quote>("/pos/quote", {
        token,
        body: {
          lines: [
            ...sentBody(sentLines),
            ...cart.map((l) => ({ ...cartBody([l])[0], line_discount: l.discount })),
          ],
          bill_discount: Number(billDiscount || 0),
          voucher_code: voucherCode.trim() || null,
          order_type: orderType || undefined,
        },
      })
        .then((q) => {
          setQuote(q);
          setPanelError(null);
        })
        .catch((e: unknown) => {
          setQuote(null);
          setPanelError(e instanceof ApiError ? e.detail : t("Total belum bisa dihitung — periksa koneksi.", "Could not calculate total — check connection."));
        })
        .finally(() => setQuoting(false));
    }, 150);
    return () => clearTimeout(handle);
  }, [cart, sentLines, billDiscount, voucherCode, token, orderType, t]);
  const cartTotal = quote
    ? Number(quote.total)
    : cart.reduce((s, l) => s + linePrice(l) * l.qty - l.discount, 0) + sentLines.reduce((s, l) => s + Number(l.line_total ?? 0), 0);

  // ── Active orders: polled, never pushed (café wifi) ──────────────────────
  const [active, setActive] = useState<ActiveOrder[] | null>(null);
  const [activeError, setActiveError] = useState<string | null>(null);
  const [activeLoading, setActiveLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // till-8: a slow, older poll must not overwrite the list fetched right after
  // a save (the held order would vanish until the next poll). Only the answer
  // to the latest request is shown.
  const activeSeq = useRef(0);
  const loadActive = useCallback(async () => {
    const seq = ++activeSeq.current;
    setActiveLoading(true);
    try {
      const rows = await api<ActiveOrder[]>("/pos/active-orders", { token });
      if (seq !== activeSeq.current) return rows;
      setActive(rows);
      setActiveError(null);
      return rows;
    } catch (e: unknown) {
      // Keep the last good list on screen, and say it may be old.
      if (seq === activeSeq.current) setActiveError(e instanceof ApiError ? e.detail : t("Tidak bisa terhubung ke server", "Could not connect to the server"));
      return null;
    } finally {
      if (seq === activeSeq.current) setActiveLoading(false);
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
      if (!receipt) return showToast(t("Struk pesanan ini belum ada di antrean cetak.", "Receipt for this order is not in the print queue yet."));
      if (receipt.status === "pending" || receipt.status === "failed") setBrowserJob(receipt.id);
      else setPrintSheet(true);
    } catch (e: unknown) {
      showToast(e instanceof ApiError ? e.detail : t("Antrean cetak tidak bisa dimuat.", "Could not load print queue."));
    }
  }
  const openOrders = (active ?? []).filter((o) => o.payment === "unpaid");
  const toSend = openOrders.filter(needsSending).length;

  // ── Holding, resuming, switching customers ───────────────────────────────
  /** Save what is on the panel to the server. Returns false (and says why)
   *  when it could not, so nobody's order is silently thrown away. */
  async function holdCurrent(quiet = false): Promise<boolean> {
    if (cart.length === 0) return true;
    if (ctx.kind === "open" && !dirty) return true;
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
    setBusy(true);
    setPanelError(null);
    try {
      let saved: ActiveOrder;
      if (ctx.kind === "open") {
        saved = await api<ActiveOrder>(`/pos/open-orders/${ctx.id}`, {
          token,
          method: "PUT",
          body: { rev: ctx.rev, lines: cartBody(cart), order_type: orderType, guest_name: guestName, table_label: tableLabel, external_ref: orderType === "pickup" ? externalRef : "" },
        });
      } else {
        saved = await api<ActiveOrder>("/pos/drafts", {
          token,
          body: {
            lines: cartBody(cart),
            order_type: orderType,
            guest_name: guestName.trim() || null,
            table_label: orderType === "dine_in" ? tableLabel.trim() || null : null,
            client_ref: holdRef.current,
            external_ref: orderType === "pickup" ? externalRef.trim() || null : null,
          },
        });
      }
      showToast(
        t(
          `${orderLabel(saved, lang)} disimpan${saved.guest_name ? ` · ${saved.guest_name}` : ""} — ada di Pesanan aktif`,
          `${orderLabel(saved, lang)} held${saved.guest_name ? ` · ${saved.guest_name}` : ""} — moved to Active orders`
        )
      );
      resetOrder();
      void loadActive();
      return true;
    } catch (e: unknown) {
      if (e instanceof ApiError && e.openBillId) setConflict({ billId: e.openBillId, message: e.detail });
      setPanelError(e instanceof ApiError ? e.detail : t("Belum tersimpan — periksa koneksi, lalu coba lagi.", "Not saved — check connection and try again."));
      if (!quiet) setDrawer(true);
      setView("new");
      void loadActive();
      return false;
    } finally {
      setBusy(false);
    }
  }

  /** Put an open order on the panel. The unsent lines become the editable cart
   *  (keeping their server uid); the sent ones are shown, locked. `keep` adds
   *  lines the cashier was building, e.g. when a table turned out to have a
   *  bill already. */
  function loadIntoPanel(o: ActiveOrder, keep: CartLine[] = []) {
    const lines: CartLine[] = [];
    const missing: string[] = [];
    for (const l of o.lines.filter((x) => !x.sent_batch)) {
      const item = l.item_id ? itemById.get(l.item_id) : undefined;
      if (!item) {
        missing.push(l.name);
        continue;
      }
      const variant = l.variant_id ? item.variants.find((v) => v.id === l.variant_id) ?? null : selectedVariant(item, freshSelection(item));
      const mods = item.modifier_groups.flatMap((g) => g.modifiers).filter((m) => l.modifier_ids.includes(m.id));
      lines.push({
        uid: `l${++lineSeq}`,
        item,
        variant,
        modifiers: mods,
        qty: Number(l.quantity),
        discount: 0,
        notes: l.notes ?? "",
        serverUid: l.uid,
        guest: l.from_guest ? `QR${l.guest_name ? ` · ${l.guest_name}` : ""}` : null,
      });
    }
    const type = HELD_TYPES.includes(o.order_type) ? o.order_type : "takeaway";
    setCart([...lines, ...keep.map((l) => ({ ...l, serverUid: null, discount: 0 }))]);
    setSentLines(o.lines.filter((x) => x.sent_batch));
    setOrderType(type);
    setGuestName(o.guest_name ?? "");
    setTableLabel(o.table_label ?? "");
    setExternalRef(o.external_ref ?? "");
    setCtx({
      kind: "open",
      id: o.id,
      rev: o.rev,
      title: titleOf(o, lang),
      source: o.source,
      baseline: fingerprint(lines, type, o.guest_name ?? "", o.table_label ?? ""),
    });
    payRef.current = newRef();
    setPanelError(
      missing.length
        ? t(
            `${missing.join(", ")} sudah tidak ada di menu — ganti atau hapus sebelum dibayar.`,
            `${missing.join(", ")} is no longer on the menu — replace or remove before checkout.`
          )
        : null
    );
    setView("new");
  }

  async function switchTo(o: ActiveOrder) {
    if (ctx.kind === "open" && ctx.id === o.id) {
      setView("new");
      return true;
    }
    if (hasWork && !(await holdCurrent(true))) return false;
    loadIntoPanel(o);
    return true;
  }

  // ── Sending a table's order to the Bar/Dapur (bill-3) ────────────────────
  const [conflict, setConflict] = useState<{ billId: string; message: string } | null>(null);
  /** "Kirim ke dapur/bar": save what is new on the table's bill and send it, in
   *  one request. Slips and the table's nota print; payment waits. */
  async function sendCurrent(): Promise<void> {
    if (busy) return;
    if (!tableLabel.trim()) {
      setPanelError(t("Isi nomor meja dulu — slip dan nota memakai nomor meja.", "Enter a table number first — tickets and table bills require one."));
      return;
    }
    setBusy(true);
    setPanelError(null);
    try {
      const saved =
        ctx.kind === "open"
          ? await api<ActiveOrder>(`/pos/open-orders/${ctx.id}`, {
              token,
              method: "PUT",
              body: { rev: ctx.rev, lines: cartBody(cart), order_type: "dine_in", guest_name: guestName, table_label: tableLabel, send: true },
            })
          : await api<ActiveOrder>("/pos/drafts", {
              token,
              body: {
                lines: cartBody(cart),
                order_type: "dine_in",
                guest_name: guestName.trim() || null,
                table_label: tableLabel.trim(),
                client_ref: holdRef.current,
                send: true,
              },
            });
      const n = cart.reduce((s, l) => s + l.qty, 0);
      showToast(
        t(
          `${orderHeading(saved, lang).main} · ${n} item dikirim ke dapur/bar — nota dicetak`,
          `${orderHeading(saved, lang).main} · ${n} ${n === 1 ? "item" : "items"} sent to bar/kitchen — table bill printed`
        )
      );
      resetOrder();
      setDrawer(false);
      void loadActive();
      void printQueue.load();
    } catch (e: unknown) {
      if (e instanceof ApiError && e.openBillId) setConflict({ billId: e.openBillId, message: e.detail });
      setPanelError(
        e instanceof ApiError
          ? e.detail
          : t(
              "Belum terkirim — periksa koneksi, lalu coba lagi. Tidak akan terkirim dua kali.",
              "Not sent — check connection and try again. It will not send twice."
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
      const bill = await api<ActiveOrder>(`/pos/open-orders/${conflict.billId}`, { token });
      const keep = ctx.kind === "new" ? cart : [];
      setConflict(null);
      holdRef.current = newRef();
      loadIntoPanel(bill, keep);
    } catch (e: unknown) {
      setPanelError(e instanceof ApiError ? e.detail : t("Tagihan meja belum bisa dibuka — coba lagi.", "Could not open table bill — try again."));
      setConflict(null);
    }
  }

  // ── Taking a sent item off a bill (bill-1: a reason, no PIN) ─────────────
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
      showToast(
        t(
          `${voiding.qty}× ${voiding.title} dibatalkan — slip BATAL ke dapur/bar`,
          `${voiding.qty}× ${voiding.title} voided — VOID slip sent to bar/kitchen`
        )
      );
      setVoiding(null);
      loadIntoPanel(updated);
      void loadActive();
      void printQueue.load();
    } catch (e: unknown) {
      setVoiding({ ...voiding, error: e instanceof ApiError ? e.detail : t("Belum tersimpan — periksa koneksi, lalu coba lagi.", "Not saved — check connection and try again.") });
      if (e instanceof ApiError && e.status === 409) void loadActive();
    } finally {
      setBusy(false);
    }
  }

  function closePanelWork() {
    if (ctx.kind === "new") {
      setCart([]);
      setPanelError(null);
      return;
    }
    if (
      ctx.kind === "open" &&
      dirty &&
      !window.confirm(t("Perubahan belum disimpan. Tutup tanpa menyimpan?", "Unsaved changes. Close without saving?"))
    )
      return;
    resetOrder();
  }

  // ── Customers, points, payment (M7-T4b, M8) ─────────────────────────────
  const [paying, setPaying] = useState(false);
  const [payMode, setPayMode] = useState<PayMode>("cash");
  const [cashPart, setCashPart] = useState("");
  // till-5a: what the customer handed over, so the receipt and the cashier see the change.
  const [tendered, setTendered] = useState("");
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [deliveryPhone, setDeliveryPhone] = useState("");
  const deliveryPhoneRef = useRef<HTMLInputElement>(null);
  const deliveryAddressRef = useRef<HTMLInputElement>(null);
  const [customer, setCustomer] = useState<CustomerLite | null>(null);
  const [customerQuery, setCustomerQuery] = useState("");
  const [customerMatches, setCustomerMatches] = useState<CustomerLite[]>([]);
  const [customerNew, setCustomerNew] = useState<{ name: string; phone: string } | null>(null);
  const [customerAttempted, setCustomerAttempted] = useState(false);
  const customerNameRef = useRef<HTMLInputElement>(null);
  const [customerError, setCustomerError] = useState<string | null>(null);
  const [loyalty, setLoyalty] = useState<Loyalty | null>(null);
  const [usePoints, setUsePoints] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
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
  const [receiptAsk, setReceiptAsk] = useState<{ id: string; title: string; amount: string; change: number } | null>(null);
  const [lineDiscountFor, setLineDiscountFor] = useState<string | null>(null);
  const [lineDiscountDraft, setLineDiscountDraft] = useState("");
  const [lineDiscountAttempted, setLineDiscountAttempted] = useState(false);
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");

  useEffect(() => {
    api<Loyalty>("/pos/loyalty", { token }).then(setLoyalty).catch(() => setLoyalty(null));
  }, [token]);
  useEffect(() => {
    if (!paying || customer || customerQuery.trim().length < 2) {
      setCustomerMatches([]);
      return;
    }
    const handle = setTimeout(() => {
      api<CustomerLite[]>(`/pos/customers?q=${encodeURIComponent(customerQuery.trim())}`, { token })
        .then(setCustomerMatches)
        .catch(() => setCustomerMatches([]));
    }, 200);
    return () => clearTimeout(handle);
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
      setCustomer(row);
      setCustomerNew(null);
      setCustomerAttempted(false);
      setCustomerQuery("");
    } catch (e: unknown) {
      setCustomerError(e instanceof ApiError ? e.detail : t("Gagal menyimpan pelanggan.", "Could not save customer."));
    }
  }

  const anyDiscount = Number(billDiscount || 0) > 0 || cart.some((l) => l.discount > 0);
  const needsPin = anyDiscount && (quote?.discount_requires_pin ?? true);
  const pointValue = Number(loyalty?.point_value ?? 0);
  const pointsUsable =
    usePoints && loyalty?.is_active && customer && pointValue > 0
      ? Math.min(Math.max(0, customer.points_balance), Math.floor(cartTotal / pointValue))
      : 0;
  const pointsAmount = pointsUsable >= (loyalty?.min_redeem_points ?? 0) ? pointsUsable * pointValue : 0;
  const moneyDue = cartTotal - pointsAmount;
  const cashAmount = payMode === "cash" ? moneyDue : payMode === "qris" || payMode === "app" ? 0 : Number(cashPart || 0);
  const qrisAmount = payMode === "app" ? 0 : moneyDue - cashAmount;
  const appAmount = payMode === "app" ? moneyDue : 0;
  const splitValid = payMode !== "split" || (cashAmount > 0 && cashAmount < moneyDue) || moneyDue === 0;
  const tenderedValue = payMode === "cash" ? Number(tendered || 0) : 0;
  const tenderedShort = payMode === "cash" && tendered !== "" && tenderedValue < cashAmount;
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

  function openPay() {
    if ((cart.length === 0 && sentLines.length === 0) || !orderType) return;
    const missing = cart.filter((l) => !itemById.has(l.item.id));
    if (missing.length) {
      setPanelError(t("Ada item yang sudah tidak ada di menu — hapus dulu.", "Some items are no longer on the menu — remove them first."));
      return;
    }
    setPayError(null);
    setBlockedPay(null);
    setManagerPin("");
    // An ojol order is normally paid inside the app; anything else never is.
    if (orderType === "pickup") setPayMode("app");
    else if (payMode === "app") setPayMode("cash");
    setDrawer(false);
    setPaying(true);
  }

  async function confirmPay() {
    if ((cart.length === 0 && sentLines.length === 0) || busy) return;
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
    const payments = [
      ...(pointsAmount > 0 ? [{ method: "points", amount: pointsAmount }] : []),
      ...(cashAmount > 0
        ? [{ method: "cash", amount: cashAmount, ...(payMode === "cash" && tenderedValue > cashAmount ? { tendered: tenderedValue } : {}) }]
        : []),
      ...(qrisAmount > 0 ? [{ method: "qris", amount: qrisAmount }] : []),
      // Owed by the app, not in the drawer: the ledger books it as a receivable.
      ...(appAmount > 0 ? [{ method: "other", amount: appAmount, reference: "ojol" }] : []),
    ];
    try {
      let res: OrderResult;
      if (ctx.kind === "open") {
        let rev = ctx.rev;
        if (dirty) {
          const saved = await api<ActiveOrder>(`/pos/open-orders/${ctx.id}`, {
            token,
            method: "PUT",
            body: { rev, lines: cartBody(cart), order_type: orderType, guest_name: guestName, table_label: tableLabel, external_ref: orderType === "pickup" ? externalRef : "" },
          });
          rev = saved.rev;
          setCtx({ ...ctx, rev, baseline: fingerprint(cart, orderType, guestName, tableLabel) });
        }
        res = await api<OrderResult>(`/pos/tickets/${ctx.id}/settle`, {
          token,
          body: {
            payments,
            rev,
            client_ref: payRef.current,
            bill_discount: Number(billDiscount || 0),
            manager_pin: needsPin ? managerPin || null : null,
            customer_id: customer?.id ?? null,
            voucher_code: quote?.voucher_code ?? null,
          },
        });
      } else {
        res = await api<OrderResult>("/pos/orders", {
          token,
          body: {
            lines: cart.map((l) => ({ ...cartBody([l])[0], line_discount: l.discount })),
            payments,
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
      const change = res.payments.reduce((n, p) => n + (p.tendered && Number(p.tendered) > Number(p.amount) ? Number(p.tendered) - Number(p.amount) : 0), 0);
      if (config?.receipt_mode === "ask") {
        setReceiptAsk({
          id: res.id,
          title: isEn
            ? `Order ${res.order_no}${res.batch_no ? ` · Add-on ${res.batch_no}` : ""}`
            : `Pesanan ${res.order_no}${res.batch_no ? ` · Tambahan ${res.batch_no}` : ""}`,
          amount: res.total,
          change,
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
      setPayMode("cash");
      setCashPart("");
      setTendered("");
      setCustomerQuery("");
      setCustomerNew(null);
      resetOrder();
      loadItems();
      loadShift();
      void loadActive();
    } catch (e: unknown) {
      // The payment reference is kept: tapping "Bayar" again after a dropped
      // connection replays this same payment instead of charging twice.
      setPayError(
        e instanceof ApiError
          ? e.detail
          : t(
              "Koneksi terputus — tekan Bayar lagi. Pembayaran tidak akan tercatat dua kali.",
              "Connection lost — tap Pay again. Payment will not be charged twice."
            )
      );
      if (e instanceof ApiError && e.status === 409) void loadActive();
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
      if (await switchTo(o)) openPay();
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
        await loadActive();
        return e instanceof ApiError ? e.detail : t("Gagal membatalkan — coba lagi.", "Could not cancel — try again.");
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
        if (ctx.kind === "open" && ctx.id === o.id) loadIntoPanel(updated);
        await loadActive();
      } catch (e: unknown) {
        showToast(e instanceof ApiError ? e.detail : t("Gagal memperbarui harga — coba lagi.", "Could not update prices — try again."));
        await loadActive();
      } finally {
        setBusyId(null);
      }
    },
    send: async (o) => {
      if (ctx.kind === "open" && ctx.id === o.id && dirty) {
        // The panel holds newer edits of this bill: send from there.
        setView("new");
        return;
      }
      setBusyId(o.id);
      try {
        const sent = await api<ActiveOrder>(`/pos/open-orders/${o.id}/send`, { token, body: { rev: o.rev } });
        showToast(
          t(
            `${orderHeading(sent, lang).main} · dikirim ke dapur/bar — nota dicetak`,
            `${orderHeading(sent, lang).main} · sent to bar/kitchen — table bill printed`
          )
        );
        if (ctx.kind === "open" && ctx.id === o.id) loadIntoPanel(sent);
        void printQueue.load();
      } catch (e: unknown) {
        showToast(e instanceof ApiError ? e.detail : t("Belum terkirim — coba lagi.", "Not sent — try again."));
      } finally {
        setBusyId(null);
        await loadActive();
      }
    },
  };

  // ── Shift and cash (M7) ──────────────────────────────────────────────────
  const [shift, setShift] = useState<Shift | null | undefined>(undefined);
  const [shiftSheet, setShiftSheet] = useState<"open" | "close" | null>(null);
  const [shiftAmount, setShiftAmount] = useState("");
  const [shiftNote, setShiftNote] = useState("");
  const [shiftResult, setShiftResult] = useState<Shift | null>(null);
  const [shiftError, setShiftError] = useState<string | null>(null);
  const [shiftAttempted, setShiftAttempted] = useState(false);
  const [showCounter, setShowCounter] = useState(false);
  const [noteCounts, setNoteCounts] = useState<Record<number, number>>({});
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
  const loadShift = useCallback(() => {
    api<Shift | null>("/pos/shift", { token }).then(setShift).catch(() => setShift(null));
  }, [token]);
  useEffect(loadShift, [loadShift]);
  // till-4 (decision 2): a café that requires it does not sell before the
  // cashier has counted the opening cash. The server refuses it too.
  const [config, setConfig] = useState<PosConfig | null>(null);
  useEffect(() => {
    api<PosConfig>("/pos/config", { token })
      .then((cfg) => {
        setConfig(cfg);
        syncLang(cfg.language_preference);
      })
      .catch(() => setConfig(null));
  }, [token, syncLang]);
  const shiftGate = !!config?.require_shift && shift === null && !shiftResult;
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
      setShiftError(e instanceof ApiError ? e.detail : t("Gagal membuka shift — coba lagi.", "Could not open shift — try again."));
    } finally {
      setBusy(false);
    }
  }

  const shiftMissing =
    shiftAmount === ""
      ? shiftSheet === "open"
        ? t("Isi modal awal — tulis 0 kalau laci kosong", "Enter opening float — type 0 if drawer is empty")
        : t("Isi uang yang dihitung di laci", "Enter the cash counted in the drawer")
      : null;
  async function submitShift() {
    if (shiftMissing) {
      setShiftAttempted(true);
      document.getElementById("shift-amount")?.focus();
      return;
    }
    const amount = Number(shiftAmount || 0);
    if (!Number.isFinite(amount) || amount < 0) return setShiftError(t("Masukkan angka yang benar.", "Enter a valid number."));
    setBusy(true);
    setShiftError(null);
    try {
      if (shiftSheet === "open") {
        setShift(await api<Shift>("/pos/shift/open", { token, body: { opening_float: amount } }));
      } else {
        const res = await api<Shift>("/pos/shift/close", { token, body: { counted_cash: amount, notes: shiftNote.trim() || null } });
        setShift(null);
        setShiftResult(res);
      }
      setShiftSheet(null);
      setShiftAmount("");
      setShiftNote("");
      setShiftAttempted(false);
      setShowCounter(false);
      setNoteCounts({});
    } catch (e: unknown) {
      setShiftError(e instanceof ApiError ? e.detail : t("Gagal menyimpan — coba lagi.", "Could not save — try again."));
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
  function openCashSheet() {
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
    setBusy(true);
    setCashError(null);
    try {
      await api("/pos/cash", {
        token,
        body: {
          kind: cashKind,
          amount,
          reason: cashReason.trim(),
          category: cashKind === "petty_cash" ? cashCategory : null,
          supplier_id: cashKind === "supplier_payment" ? cashSupplier || null : null,
        },
      });
      setCashSheet(false);
      setCashInput("");
      setCashReason("");
      const kindWord =
        cashKind === "cash_in"
          ? t("Kas masuk", "Cash in")
          : cashKind === "bank_drop"
            ? t("Setor bank", "Bank drop")
            : cashKind === "supplier_payment"
              ? t("Bayar supplier", "Supplier payment")
              : t("Kas keluar", "Petty cash");
      showToast(`${kindWord} ${formatRupiah(amount)} ${t("dicatat", "recorded")}`);
      loadShift();
    } catch (e: unknown) {
      setCashError(e instanceof ApiError ? e.detail : t("Gagal menyimpan — coba lagi.", "Could not save — try again."));
    } finally {
      setBusy(false);
    }
  }

  // ── Panel props, shared by the side panel and the drawer ────────────────
  const panelCtx: PanelContext = ctx.kind === "new" ? { kind: "new" } : { kind: "open", title: ctx.title, source: ctx.source, dirty };
  const panelLines = cart.map((l) => ({
    uid: l.uid,
    title: displayName(l.item, l.variant),
    modifiers: l.modifiers.map((m) => m.name),
    notes: l.notes,
    qty: l.qty,
    unitPrice: linePrice(l),
    discount: l.discount,
    maxQty: Math.max(0, stockCap(l.item) - cart.filter((o) => o.item.id === l.item.id && o.uid !== l.uid).reduce((n, o) => n + o.qty, 0)),
    guest: l.guest ?? null,
  }));
  const panelSent: SentPanelLine[] = sentLines.map((l, i) => ({
    uid: l.uid ?? `s${i}`,
    title: l.size ? `${l.name} · ${l.size}` : l.name,
    modifiers: l.modifiers,
    notes: l.notes ?? "",
    qty: Number(l.quantity),
    lineTotal: Number(l.line_total ?? 0),
    batch: l.sent_batch ?? 1,
  }));
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (picker || receiptAsk || printSheet || browserJob || previewJob) return;
      if (conflict) {
        setConflict(null);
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
      } else if (drawer) {
        setDrawer(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, browserJob, cashSheet, conflict, drawer, lineDiscountFor, noteFor, paying, picker, previewJob, printSheet, receiptAsk, shiftResult, shiftSheet, voiding]);

  /** One product on the till's grid, in a section or in search results. */
  const productTile = (item: PosItem, filtered = false) => {
    const stock = Number(item.current_stock);
    const out = !item.made_to_order && stock <= 0;
    const low = !item.made_to_order && !out && stock <= Number(item.reorder_threshold);
    const inCart = cart.filter((l) => l.item.id === item.id).reduce((n, l) => n + l.qty, 0);
    const asks = !isQuickAdd(item);
    const minPrice = item.variants.length > 1 ? Math.min(...item.variants.map((v) => Number(v.sell_price))) : Number(item.sell_price);
    return (
      <button
        key={item.id}
        type="button"
        disabled={out}
        title={item.name}
        data-selected={inCart > 0 || undefined}
        data-soldout={out || undefined}
        onClick={() => openProduct(item)}
        className={`glass-card pos-tile group relative flex flex-col items-start px-2.5 text-left disabled:cursor-not-allowed xl:min-h-[5.25rem] xl:px-3 xl:py-2.5 ${
          filtered ? "min-h-[5.75rem] py-2.5" : "min-h-[4.625rem] py-2"
        }`}
      >
        {inCart > 0 && (
          <span
            key={inCart}
            className="badge-pop absolute right-2 top-2 flex h-6 min-w-6 items-center justify-center rounded-full bg-[color:var(--accent-fill)] px-1.5 text-[12px] font-bold tabular-nums text-[color:var(--on-accent)]"
          >
            {inCart}
          </span>
        )}
        <span
          className={`line-clamp-2 font-semibold leading-snug xl:text-[15px] ${
            filtered ? "text-[14.5px]" : "text-[14px]"
          } ${inCart > 0 ? "pr-7" : ""} ${out ? "ink-soft line-through" : ""}`}
        >
          {item.name}
        </span>
        <span
          className={`mt-auto flex w-full justify-between pt-1.5 xl:flex-row xl:items-center xl:gap-1.5 xl:pt-2 ${
            filtered ? "flex-col items-start gap-1" : "items-center gap-1"
          }`}
        >
          <span
            className={`whitespace-nowrap font-semibold tabular-nums xl:text-[14.5px] ${
              filtered ? "text-[14.5px]" : "text-[13.5px]"
            } ${out ? "ink-soft font-medium" : ""}`}
          >
            {item.variants.length > 1 ? <span className="ink-soft text-[12px] font-normal">{t("dari ", "from ")}</span> : null}
            {formatRupiah(item.variants.length > 1 ? minPrice : item.sell_price)}
          </span>
          {out ? (
            <span className="pill-bad shrink-0 px-1.5 py-0 text-[12px] uppercase tracking-[0.04em]">{t("Habis", "Out")}</span>
          ) : low ? (
            <span className="pill-warn shrink-0 px-1.5 py-0 text-[12px] tabular-nums">{t(`Sisa ${formatQty(stock)}`, `${formatQty(stock)} left`)}</span>
          ) : asks ? (
            <span className="ink-soft inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-[12px] font-medium" aria-label={t("ada pilihan", "options")}>
              <span className={filtered ? "inline" : "hidden xl:inline"}>{t("Opsi", "Options")}</span>
              <IconChevronRight className="h-3.5 w-3.5" />
            </span>
          ) : null}
        </span>
      </button>
    );
  };

  const panel = (onClose?: () => void) => (
    <OrderPanel
      context={panelCtx}
      lines={panelLines}
      sentLines={panelSent}
      quote={quote}
      quoting={quoting}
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
        ctx.kind === "open"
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
      onClear={closePanelWork}
      onHold={() => void holdCurrent()}
      onSend={tableBill ? () => void sendCurrent() : null}
      onPay={openPay}
      onClose={onClose}
      error={panelError}
      busy={busy}
    />
  );
  const count = cart.reduce((n, l) => n + l.qty, 0);
  const panelTitle = ctx.kind === "open" ? ctx.title : t("Pesanan baru", "New order");

  return (
    <div className="min-h-[100dvh]">
      <header className="hairline-b sticky-bar sticky top-0 z-30">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center gap-x-2 gap-y-2 px-4 py-1.5 lg:flex-nowrap xl:gap-x-4 xl:py-2">
          <div className="flex min-w-0 items-center lg:min-w-[144px] xl:w-44">
            <BrandMark name={businessName} showWordmark={businessName === "Poernama"} size="sm" className="-translate-y-px max-w-[104px] lg:max-w-[168px]" />
          </div>
          <nav aria-label={t("Ruang kerja kasir", "POS workspace")} className="order-last w-full lg:order-none lg:w-auto lg:flex-1 lg:text-center">
            <div className="segmented has-slide flex w-full lg:inline-flex lg:w-auto lg:max-w-full" role="tablist">
              <SlideIndicator className="segmented-thumb" watch={`${view}-${count}-${openOrders.length}-${toSend}-${isEn}-${panelTitle}`} />
              {(
                [
                  ["new", panelTitle, count],
                  ["active", t("Pesanan aktif", "Active orders"), openOrders.length],
                  ["history", t("Riwayat transaksi", "Transactions"), null],
                ] as [View, string, number | null][]
              ).map(([id, label, n]) => {
                const activeTab = view === id;
                const showWarnCount = id === "active" && toSend > 0;
                const showPlainCount = n !== null && n > 0 && !(showWarnCount && toSend === n);
                return (
                  <button
                    key={id}
                    role="tab"
                    aria-selected={activeTab}
                    data-slide-active={activeTab || undefined}
                    onClick={() => setView(id)}
                    className="segmented-item relative flex min-h-[2.75rem] min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap px-2.5 text-[13.5px] lg:flex-initial lg:px-2 xl:px-4 xl:text-sm"
                  >
                    <span className="truncate">{label}</span>
                    {showPlainCount && <span className={`tabular-nums ${activeTab ? "font-semibold" : "ink-soft"}`}>{n}</span>}
                    {showWarnCount && (
                      <span
                        className="pill-warn px-2 py-0.5 tabular-nums"
                        aria-label={t(`${toSend} pesanan perlu dikirim ke dapur/bar`, `${toSend} orders waiting to be sent to bar/kitchen`)}
                      >
                        {toSend}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </nav>
          <div className="ml-auto flex shrink-0 items-center gap-1 lg:ml-0 lg:gap-0 xl:gap-1.5">
            {shift === undefined ? null : shift === null ? (
              <button
                onClick={() => {
                  setShiftError(null);
                  setShiftAttempted(false);
                  setShowCounter(false);
                  setNoteCounts({});
                  setShiftSheet("open");
                }}
                className="btn-quiet min-h-[2.75rem] whitespace-nowrap px-3.5 py-1.5 text-sm font-semibold"
                style={{ color: "var(--warn)", background: "var(--warn-bg)", boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--warn) 30%, transparent)" }}
              >
                {t("Buka shift", "Open shift")}
              </button>
            ) : (
              <button
                onClick={() => {
                  setShiftError(null);
                  setShiftAttempted(false);
                  setShowCounter(false);
                  setNoteCounts({});
                  setShiftSheet("close");
                }}
                className="flex min-h-[2.75rem] shrink-0 items-center gap-1.5 rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-2 py-1 text-left transition-colors hover:bg-[color:var(--surface-inset)] active:bg-[color:var(--row-press)] xl:gap-2 xl:px-3"
                title={t("Tutup shift", "Close shift")}
              >
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--good)" }} aria-hidden />
                <span>
                  <span className="ink-soft block whitespace-nowrap text-[12px] font-medium leading-tight">{t("Kas seharusnya", "Expected cash")}</span>
                  <span className="block whitespace-nowrap text-[13.5px] font-semibold tabular-nums leading-tight">{formatRupiah(shift.expected_cash ?? shift.opening_float)}</span>
                </span>
              </button>
            )}
            <button
              onClick={() => setPrintSheet(true)}
              className="icon-btn h-11 min-w-[2.75rem] w-auto gap-1.5 rounded-xl px-2.5 text-sm"
              title={t("Antrean cetak", "Print queue")}
              aria-label={t("Antrean cetak", "Print queue")}
              style={{ color: printQueue.attention > 0 ? "var(--bad)" : printQueue.error ? "var(--warn)" : "var(--ink-soft)" }}
            >
              <IconPrinter className="h-[18px] w-[18px] shrink-0" />
              {printQueue.attention > 0 ? (
                <span className="whitespace-nowrap tabular-nums">
                  {t(
                    `${printQueue.attention} perlu dicek`,
                    `${printQueue.attention} ${printQueue.attention === 1 ? "issue" : "issues"}`
                  )}
                </span>
              ) : printQueue.waiting > 0 ? (
                <span className="whitespace-nowrap tabular-nums">
                  {t(`${printQueue.waiting} antre`, `${printQueue.waiting} queued`)}
                </span>
              ) : (
                <span className="hidden xl:inline">{t("Cetak", "Print")}</span>
              )}
            </button>
            <button onClick={openCashSheet} className="icon-btn ink-soft h-11 min-w-[2.75rem] w-auto gap-1.5 rounded-xl px-2.5 text-sm" title={t("Kas masuk / keluar", "Cash in / out")} aria-label={t("Kas masuk / keluar", "Cash in / out")}>
              <IconWallet className="h-[18px] w-[18px]" /> <span className="hidden xl:inline">{t("Kas", "Cash")}</span>
            </button>
            <ThemeToggle scope="pos" className="h-11 w-11 rounded-xl" />
            {/* Who is on the till, and the way to hand it over: one control. */}
            <button
              onClick={onLock}
              className="ml-0.5 flex h-11 items-center gap-1.5 rounded-full border border-[color:var(--border)] bg-[color:var(--surface)] pl-1.5 pr-2 transition-colors hover:bg-[color:var(--surface-inset)] active:bg-[color:var(--row-press)] xl:gap-2 xl:pr-3"
              title={t("Kunci kasir", "Lock POS")}
              aria-label={t(`Kasir ${staffName} — kunci kasir`, `Cashier ${staffName} — lock POS`)}
            >
              <span className="surface-inset flex h-8 w-8 items-center justify-center rounded-full text-[12px] font-semibold" style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}>
                {initials(staffName)}
              </span>
              <span className="hidden max-w-[4.75rem] truncate text-sm font-semibold sm:inline xl:max-w-[7rem]">{staffName}</span>
              <IconLock className="ink-faint h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {/* A bridge that has stopped cannot say so itself, so this comes from the
          server's own view of when it last heard from the tablet. */}
      {printQueue.alerts.length > 0 && (
        <div className="mx-auto max-w-[1440px] px-4 pt-3">
          <div className="notice notice-warn flex flex-wrap items-center justify-between gap-2 text-sm" role="alert">
            <span>{printQueue.alerts.join(" ")}</span>
            <button onClick={() => setPrintSheet(true)} className="inline-flex min-h-[2.75rem] items-center rounded-xl px-2.5 font-semibold underline underline-offset-2">
              {t("Lihat antrean cetak", "View print queue")}
            </button>
          </div>
        </div>
      )}

      <main className="mx-auto max-w-[1440px] px-4">
        {view === "new" && (
          <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_372px] lg:gap-4 xl:grid-cols-[minmax(0,1fr)_412px]">
            <div className="min-w-0 pb-32 pt-2 lg:pb-3 xl:pb-5 xl:pt-3">
              <div className="flex items-center gap-2.5">
                <label className="relative block min-w-0 flex-1">
                  <span className="sr-only">{t("Cari menu", "Search menu")}</span>
                  <IconSearch className="ink-soft pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className="field pos-search h-11 rounded-xl pl-10 pr-11 text-[15px]"
                    placeholder={t("Cari menu", "Search menu")}
                    type="search"
                  />
                  {search && (
                    <button
                      type="button"
                      onClick={() => setSearch("")}
                      aria-label={t("Hapus pencarian", "Clear search")}
                      className="icon-btn absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 rounded-xl"
                    >
                      <IconClose className="h-4 w-4" />
                    </button>
                  )}
                </label>
                {ctx.kind === "open" && <span className="pill-warn shrink-0 py-1.5 text-[12.5px]">{ctx.title}</span>}
              </div>
              {itemsError && (
                <p className="notice notice-bad mt-3 flex items-center justify-between gap-3">
                  {itemsError}
                  <button onClick={loadItems} className="inline-flex min-h-[2.75rem] items-center rounded-xl px-2.5 font-semibold underline underline-offset-2">
                    {t("Coba lagi", "Try again")}
                  </button>
                </p>
              )}
              {items === null ? (
                <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:gap-2.5">
                  {Array.from({ length: 12 }).map((_, i) => (
                    <div key={i} className="glass-card pos-tile skeleton h-[4.625rem] xl:h-[5.25rem]" />
                  ))}
                </div>
              ) : visible.length === 0 ? (
                <div className="glass-card pos-pane mt-6 px-6 py-12 text-center">
                  <p className="text-[16px] font-semibold">
                    {search
                      ? t(`Tidak ada menu "${search}".`, `No menu items matching "${search}".`)
                      : t("Menu belum diisi", "No menu items yet")}
                  </p>
                  <p className="ink-soft mt-1 text-sm">
                    {search
                      ? t("Coba kata kunci lain atau lihat semua kategori.", "Try another keyword or browse all categories.")
                      : t("Tambahkan barang di dashboard untuk mulai berjualan.", "Add items in the dashboard to start selling.")}
                  </p>
                  {search && (
                    <button type="button" onClick={() => setSearch("")} className="btn-quiet mt-4 min-h-[2.75rem] px-4 py-2 text-sm">
                      {t("Hapus pencarian", "Clear search")}
                    </button>
                  )}
                </div>
              ) : search.trim() || groups.length < 2 ? (
                <div className="mt-3">
                  {search.trim() && (
                    <p className="ink-soft mb-2 text-[12.5px] font-medium tabular-nums">
                      {isEn
                        ? `${visible.length} ${visible.length === 1 ? "item" : "items"} found`
                        : `${visible.length} menu ditemukan`}
                    </p>
                  )}
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:gap-2.5">
                    {visible.map((item) => productTile(item, Boolean(search.trim())))}
                  </div>
                </div>
              ) : (
                <>
                  {/* till-10: jump to one section, or read them all in order */}
                  <div className="chip-row -mx-1 mt-2 flex gap-2 overflow-x-auto px-1" role="group" aria-label={t("Kategori menu", "Menu categories")}>
                    {[
                      { name: null as string | null, label: t("Semua", "All"), total: sellable.length },
                      ...groups.map((g) => ({ name: g.name as string | null, label: g.name, total: g.items.length })),
                    ].map((c) => {
                      const on = activeCategory === c.name;
                      return (
                        <button
                          key={c.name ?? "*"}
                          type="button"
                          onClick={() => setCategory(c.name)}
                          aria-pressed={on}
                          className="choice-chip min-h-[2.75rem] shrink-0 whitespace-nowrap px-3.5 text-[13.5px]"
                        >
                          {c.label}
                          <span className={`tabular-nums text-[12px] ${on ? "opacity-90" : "ink-soft"}`}>{c.total}</span>
                        </button>
                      );
                    })}
                  </div>
                  {groups
                    .filter((g) => activeCategory === null || g.name === activeCategory)
                    .map((g) => (
                      <section key={g.name} className="mt-2 xl:mt-2.5" aria-labelledby={`cat-${g.name}`}>
                        <h2 id={`cat-${g.name}`} className="mb-1 flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.08em] text-[color:var(--ink-soft)] xl:mb-1.5">
                          <span>{g.name}</span>
                          <span className="tabular-nums">{g.items.length}</span>
                          <span className="h-px flex-1 bg-[color:var(--border)]" aria-hidden />
                        </h2>
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:gap-2.5">
                          {g.items.map((item) => productTile(item, activeCategory !== null))}
                        </div>
                      </section>
                    ))}
                </>
              )}
            </div>

            {/* Wide till: the order is always in view */}
            <aside className="hidden lg:block">
              <div className="glass-card pos-pane sticky top-[4.25rem] my-2 h-[calc(100dvh-5rem)] overflow-hidden p-0 xl:top-[4.5rem] xl:h-[calc(100dvh-5.25rem)]">{panel()}</div>
            </aside>

            {/* Tablet: a persistent summary that opens the drawer */}
            <div className="fixed inset-x-0 bottom-0 z-20 px-4 pb-4 lg:hidden">
              <div className="dock mx-auto flex max-w-3xl items-center gap-3 rounded-3xl px-4 py-3">
                <button onClick={() => setDrawer(true)} className="min-w-0 flex-1 text-left" aria-label={t("Lihat pesanan", "View order")}>
                  <p className="ink-soft truncate text-[13px] font-medium">
                    {panelTitle} ·{" "}
                    {count > 0
                      ? isEn
                        ? `${count} ${sentLines.length ? "new " : ""}${count === 1 ? "item" : "items"} · view`
                        : `${count} item${sentLines.length ? " baru" : ""} · lihat`
                      : sentLines.length
                        ? t("semua terkirim", "all sent")
                        : t("kosong", "empty")}
                    {tableBill && cart.length > 0 && !tableLabel.trim() && (
                      <span style={{ color: "var(--warn)" }}>{t(" · isi nomor meja", " · enter table no.")}</span>
                    )}
                    {count > 0 && !orderType && (
                      <span style={{ color: "var(--warn)" }}>{t(" · pilih jenis pesanan", " · choose order type")}</span>
                    )}
                  </p>
                  <p className="text-[22px] font-semibold tabular-nums tracking-[-0.02em]">
                    {formatRupiah(cartTotal)}
                  </p>
                </button>
                <button onClick={() => setDrawer(true)} className="btn-quiet px-4 py-3 text-sm">
                  {t("Pesanan", "Order")}
                </button>
                {tableBill && cart.length > 0 ? (
                  <button onClick={() => void sendCurrent()} disabled={busy || !tableLabel.trim()} className="btn-accent px-6 py-3">
                    {t("Kirim", "Send")}
                  </button>
                ) : (
                  <button onClick={openPay} disabled={(cart.length === 0 && sentLines.length === 0) || busy || !orderType} className="btn-accent px-6 py-3">
                    {t("Bayar", "Pay")}
                  </button>
                )}
              </div>
            </div>
            {drawer && (
              <div className="sheet-scrim lg:hidden" onClick={() => setDrawer(false)}>
                <div className="sheet-panel h-[88dvh] sm:max-w-lg" onClick={(e) => e.stopPropagation()}>
                  {panel(() => setDrawer(false))}
                </div>
              </div>
            )}
          </div>
        )}

        {view === "active" && (
          <div className="pb-2 pt-2">
            <ActiveOrders
              orders={active}
              stale={activeLoading && active === null}
              error={activeError}
              busyId={busyId}
              actions={actions}
              onRetry={() => void loadActive()}
              onNewOrder={() => setView("new")}
              printSlot={(o) => (
                <div className="surface-inset mt-3 rounded-2xl px-3 py-2.5">
                  <p className="text-[13px] font-semibold">{t("Cetakan", "Print jobs")}</p>
                  <ul className="mt-1 space-y-2">
                    {o.print_jobs.map((p) => {
                      const st = printStatusMeta(p.status, lang);
                      return (
                      <li key={p.job_id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                        <span className="text-[13px]">
                          {printKindLabel(p.kind, lang)}
                          {p.batch
                            ? p.batch > 1
                              ? t(` · tambahan ${p.batch - 1}`, ` · add-on ${p.batch - 1}`)
                              : t(" · kiriman pertama", " · first batch")
                            : ""}
                          <span className="ink-faint">
                            {" "}
                            · {printerLabel(p.printer, lang)}
                            {p.reprints ? t(` · cetak ulang ${p.reprints}×`, ` · reprinted ${p.reprints}×`) : ""}
                          </span>
                        </span>
                        <span className={st.cls}>{st.text}</span>
                        <div className="w-full">
                          <PrintJobActions
                            job={{ id: p.job_id, status: p.status, printer: p.printer }}
                            token={token}
                            compact
                            onChanged={() => {
                              void loadActive();
                              void printQueue.load();
                            }}
                            onBrowserPrint={setBrowserJob}
                            onPreview={setPreviewJob}
                          />
                        </div>
                      </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            />
          </div>
        )}

        {view === "history" && (
          <div className="pb-2 pt-2">
            <TransactionsView
              token={token}
              whatsappLive={!!config?.whatsapp_receipts}
              onNewOrder={() => setView("new")}
              onReversed={() => {
                loadShift();
                loadItems();
                void loadActive();
              }}
            />
          </div>
        )}
      </main>

      {picker && (
        <PosProductPicker
          key={`${picker.item.id}:${picker.editUid ?? "new"}`}
          product={picker.item}
          category={picker.item.menu_category}
          initial={picker.initial}
          editing={picker.editUid !== null}
          maxQty={Math.max(
            0,
            stockCap(picker.item) - cart.filter((l) => l.item.id === picker.item.id && l.uid !== picker.editUid).reduce((n, l) => n + l.qty, 0)
          )}
          meta={
            picker.item.made_to_order
              ? t("dibuat saat dipesan", "made to order")
              : t(`sisa ${formatQty(picker.item.current_stock)} ${picker.item.unit}`, `${formatQty(picker.item.current_stock)} ${picker.item.unit} left`)
          }
          onSubmit={(sel) => {
            putInCart(picker.item, sel, picker.editUid);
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
        <div className="sheet-scrim z-[60]" onClick={() => setLineDiscountFor(null)}>
          <div role="dialog" aria-modal="true" aria-label={t("Diskon item", "Item discount")} className="sheet-panel block px-6 pb-6 pt-5 sm:max-w-md" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <span className="surface-inset ink-soft mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
                  <IconTag className="h-[18px] w-[18px]" />
                </span>
                <div className="min-w-0">
                  <p className="text-[19px] font-semibold leading-tight tracking-[-0.015em]">{t("Diskon item", "Item discount")}</p>
                  <p className="ink-soft mt-0.5 truncate text-sm tabular-nums">
                    {target ? `${target.item.name} · ${formatRupiah(gross)}` : t("Potongan untuk baris ini saja", "Discount for this line only")}
                  </p>
                </div>
              </div>
              <button type="button" onClick={() => setLineDiscountFor(null)} aria-label={t("Tutup", "Close")} className="icon-btn -mr-1.5 -mt-1 h-11 w-11 shrink-0 rounded-full">
                <IconClose className="h-5 w-5" />
              </button>
            </div>
            <label className="relative mt-4 block">
              <span className="ink-soft pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-lg font-medium">Rp</span>
              <MoneyInput
                id="line-discount-amount"
                autoFocus
                maxDigits={9}
                value={lineDiscountDraft}
                onValue={(v) => {
                  setLineDiscountDraft(v);
                  setLineDiscountAttempted(false);
                }}
                onKeyDown={(e) => e.key === "Enter" && save()}
                className="field h-14 rounded-2xl pl-12 text-2xl font-semibold tabular-nums"
                placeholder="0"
                aria-label={t("Diskon dalam rupiah", "Discount in rupiah")}
                aria-required="true"
                aria-invalid={showDiscountError || undefined}
                data-invalid={showDiscountError || undefined}
              />
            </label>
            {presets.length > 0 && (
              <div className="mt-2.5 grid grid-cols-3 gap-1.5" role="group" aria-label={t("Pilihan cepat diskon", "Quick discount presets")}>
                {presets.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    aria-pressed={value === p.amount}
                    onClick={() => {
                      setLineDiscountDraft(String(p.amount));
                      setLineDiscountAttempted(false);
                    }}
                    className="choice-chip min-h-[2.75rem] justify-center px-2.5 text-[13px] tabular-nums"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            )}
            {gross > 0 && value > 0 && value <= gross && (
              <div className="surface-inset mt-3 flex items-baseline justify-between rounded-xl px-3.5 py-2.5 text-sm tabular-nums">
                <span className="ink-soft">{t("Harga setelah diskon", "Price after discount")}</span>
                <span className="font-semibold">
                  <span className="ink-soft mr-2 text-xs font-normal line-through">{formatRupiah(gross)}</span>
                  <span style={{ color: "var(--good)" }}>{formatRupiah(after)}</span>
                </span>
              </div>
            )}
            <div className="mt-4 flex gap-2">
              {target && target.discount > 0 && (
                <button
                  onClick={() => {
                    setCart((c) => c.map((l) => (l.uid === lineDiscountFor ? { ...l, discount: 0 } : l)));
                    setLineDiscountFor(null);
                  }}
                  className="btn-quiet min-h-[3rem] px-4 text-[color:var(--bad)]"
                >
                  {t("Hapus", "Remove")}
                </button>
              )}
              <button onClick={() => setLineDiscountFor(null)} className="btn-quiet min-h-[3rem] px-4">
                {t("Batal", "Cancel")}
              </button>
              <button onClick={save} aria-disabled={!!discountMissing || undefined} className="btn-accent min-h-[3rem] flex-1">
                {t("Simpan", "Save")}
              </button>
            </div>
            <FormHint missing={discountMissing} className={showDiscountError ? "!font-semibold !text-[color:var(--bad)]" : ""} />
          </div>
        </div>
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
        <div className="sheet-scrim z-[60]" onClick={() => setNoteFor(null)}>
          <div role="dialog" aria-modal="true" aria-label={t("Catatan item", "Item note")} className="sheet-panel block px-6 pb-6 pt-5 sm:max-w-md" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <span className="surface-inset ink-soft mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl" style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}>
                  <IconNote className="h-[18px] w-[18px]" />
                </span>
                <div className="min-w-0">
                  <p className="text-[19px] font-semibold leading-tight tracking-[-0.015em]">{t("Catatan item", "Item note")}</p>
                  <p className="ink-soft mt-0.5 truncate text-sm">
                    {target
                      ? `${target.item.name} · ${t("ikut tercetak di slip bar/dapur", "prints on bar/kitchen slip")}`
                      : t("Ikut tercetak di slip bar/dapur", "Prints on bar/kitchen slip")}
                  </p>
                </div>
              </div>
              <button type="button" onClick={() => setNoteFor(null)} aria-label={t("Tutup", "Close")} className="icon-btn -mr-1.5 -mt-1 h-11 w-11 shrink-0 rounded-full">
                <IconClose className="h-5 w-5" />
              </button>
            </div>
            <div className="mt-4 flex flex-wrap gap-1.5" role="group" aria-label={t("Catatan cepat", "Quick notes")}>
              {quickNotes.map((phrase) => {
                const active = noteDraft
                  .split(",")
                  .some((p) => p.trim().toLowerCase() === phrase.toLowerCase());
                return (
                  <button
                    key={phrase}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setNoteDraft((cur) => toggleQuickNote(cur, phrase))}
                    className="choice-chip min-h-[2.75rem] px-3 text-[13px]"
                  >
                    {phrase}
                  </button>
                );
              })}
            </div>
            <input
              autoFocus
              value={noteDraft}
              maxLength={200}
              onChange={(e) => setNoteDraft(e.target.value.slice(0, 200))}
              onKeyDown={(e) => e.key === "Enter" && save(noteDraft)}
              className="field mt-3 h-12 select-text rounded-xl"
              placeholder={notePlaceholder}
              aria-label={t("Catatan untuk bar/dapur", "Note for bar/kitchen")}
            />
            <div className="mt-4 flex gap-2">
              {target?.notes && (
                <button onClick={() => save("")} className="btn-quiet min-h-[3rem] px-4 text-[color:var(--bad)]">
                  {t("Hapus", "Remove")}
                </button>
              )}
              <button onClick={() => setNoteFor(null)} className="btn-quiet min-h-[3rem] px-4">
                {t("Batal", "Cancel")}
              </button>
              <button onClick={() => save(noteDraft)} disabled={noteDraft.trim() === (target?.notes ?? "")} className="btn-accent min-h-[3rem] flex-1">
                {t("Simpan catatan", "Save note")}
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {paying && (() => {
        const totalItemCount = count + sentLines.reduce((n, l) => n + Number(l.quantity), 0);
        const changeDue = payMode === "cash" && tenderedValue > cashAmount ? tenderedValue - cashAmount : 0;
        const changeParts = changeDue > 0 ? changeBreakdown(changeDue, lang) : [];
        const cashOptions = payMode === "cash" && cashAmount > 0 ? quickCashOptions(cashAmount) : [];
        const splitPct = moneyDue > 0 ? Math.min(100, Math.max(0, Math.round((cashAmount / moneyDue) * 100))) : 0;
        const totalSavings =
          Number(quote?.discount_total ?? 0) + Number(quote?.promo_total ?? 0) + Number(quote?.voucher_total ?? 0) + pointsAmount;
        return (
        <div className="sheet-scrim z-[55]" onClick={() => !busy && setPaying(false)}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("Pembayaran", "Payment")}
            className="sheet-panel max-h-[min(92dvh,690px)] sm:max-w-[54rem]"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Pinned header (outside scroll so fade mask never clips it) */}
            <header className="hairline-b flex items-center justify-between gap-3 px-6 py-3.5">
              <div className="flex min-w-0 items-center gap-2">
                <h2 className="truncate text-[17px] font-semibold tracking-[-0.015em]">{t("Pembayaran", "Payment")}</h2>
                <span className="pill-quiet shrink-0 tabular-nums">
                  {panelTitle} · {totalItemCount} {isEn ? (totalItemCount === 1 ? "item" : "items") : "item"}
                </span>
                {orderType && <span className="pill-quiet hidden shrink-0 sm:inline-flex">{serviceLabel(orderType, lang)}</span>}
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => setPaying(false)}
                aria-label={t("Tutup", "Close")}
                className="icon-btn -mr-1.5 h-11 w-11 shrink-0 rounded-full"
              >
                <IconClose className="h-5 w-5" />
              </button>
            </header>

            {/* Two-column landscape tender layout: ledger & optional adjustments left, fast tender right */}
            <div className="grid min-h-0 flex-1 overflow-y-auto md:grid-cols-[minmax(0,1fr)_minmax(0,1.08fr)] md:divide-x md:divide-[color:var(--hairline)]">
              <div className="px-6 py-4">
                <p className="ink-soft text-[12.5px] font-medium">{t("Total tagihan", "Amount due")}</p>
                <p className="mt-0.5 text-[38px] font-semibold leading-none tabular-nums tracking-[-0.03em]">{formatRupiah(moneyDue)}</p>
                {totalSavings > 0 && (
                  <p className="mt-1.5 inline-flex items-center rounded-full px-2.5 py-0.5 text-[12px] font-semibold tabular-nums" style={{ background: "var(--good-bg)", color: "var(--good)" }}>
                    {t("Hemat", "Saved")} {formatRupiah(totalSavings)}
                    {quote && Number(quote.promo_total) > 0 ? ` · ${quote.promos.map((p) => p.name).join(", ")}` : ""}
                  </p>
                )}

                {quote && Number(quote.subtotal) !== Number(quote.total) && (
                  <dl className="surface-inset mt-3 space-y-1 rounded-xl px-3.5 py-2.5 text-[12.5px] tabular-nums">
                    <div className="flex justify-between">
                      <dt className="ink-soft">Subtotal</dt>
                      <dd className="font-medium">{formatRupiah(quote.subtotal)}</dd>
                    </div>
                    {Number(quote.discount_total) > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">{t("Diskon", "Discount")}</dt>
                        <dd className="font-semibold text-[color:var(--good)]">−{formatRupiah(quote.discount_total)}</dd>
                      </div>
                    )}
                    {Number(quote.promo_total) > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">Promo</dt>
                        <dd className="font-semibold text-[color:var(--good)]">−{formatRupiah(quote.promo_total)}</dd>
                      </div>
                    )}
                    {Number(quote.voucher_total) > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">Voucher {quote.voucher_code ?? ""}</dt>
                        <dd className="font-semibold text-[color:var(--good)]">−{formatRupiah(quote.voucher_total)}</dd>
                      </div>
                    )}
                    {Number(quote.service_charge) > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">Service</dt>
                        <dd className="font-medium">{formatRupiah(quote.service_charge)}</dd>
                      </div>
                    )}
                    {Number(quote.tax_total) > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">{taxLineLabel(quote.tax_label, quote.tax_rate, quote.tax_inclusive, lang)}</dt>
                        <dd className="font-medium">{formatRupiah(quote.tax_total)}</dd>
                      </div>
                    )}
                    {pointsAmount > 0 && (
                      <div className="flex justify-between">
                        <dt className="ink-soft">{t("Poin dipakai", "Points redeemed")}</dt>
                        <dd className="font-semibold text-[color:var(--good)]">−{formatRupiah(pointsAmount)}</dd>
                      </div>
                    )}
                  </dl>
                )}

                {orderType === "delivery" && (
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <input
                      ref={deliveryPhoneRef}
                      inputMode="tel"
                      value={deliveryPhone}
                      onChange={(e) => setDeliveryPhone(e.target.value.slice(0, 32))}
                      className="field col-span-2 h-11 rounded-xl text-sm tabular-nums"
                      placeholder={customer?.phone ? `${t("HP", "Phone")}: ${customer.phone}` : t("Nomor HP penerima", "Recipient phone number")}
                      aria-required={!customer?.phone || undefined}
                      aria-invalid={showDeliveryPhoneError || undefined}
                      data-invalid={showDeliveryPhoneError || undefined}
                    />
                    <input
                      ref={deliveryAddressRef}
                      value={deliveryAddress}
                      onChange={(e) => setDeliveryAddress(e.target.value.slice(0, 300))}
                      className="field col-span-2 h-11 rounded-xl text-sm"
                      placeholder={t("Alamat pengantaran", "Delivery address")}
                      aria-required="true"
                      aria-invalid={showDeliveryAddressError || undefined}
                      data-invalid={showDeliveryAddressError || undefined}
                    />
                  </div>
                )}

                <div className="mt-3.5">
                  <span className="ink-soft text-[12.5px] font-medium">{t("Pelanggan terdaftar (opsional)", "Registered customer (optional)")}</span>
                  {customer ? (
                    <div className="surface-inset mt-1 flex items-center justify-between rounded-xl px-3 py-2 text-sm">
                      <span className="truncate">
                        <span className="font-semibold">{customer.name}</span>
                        {customer.phone ? <span className="ink-soft"> · {customer.phone}</span> : null}
                        {loyalty?.is_active ? <span className="ink-soft"> · {customer.points_balance} {t("poin", "pts")}</span> : null}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setCustomer(null);
                          setUsePoints(false);
                        }}
                        className="ink-soft ml-2 inline-flex min-h-[2.75rem] shrink-0 items-center rounded-xl px-3 text-[13px] font-medium hover:bg-[color:var(--row-hover)] hover:text-[color:var(--ink)]"
                      >
                        {t("ganti", "change")}
                      </button>
                    </div>
                  ) : customerNew ? (
                    <div className="mt-1 grid grid-cols-2 gap-2">
                      <input
                        ref={customerNameRef}
                        autoFocus
                        value={customerNew.name}
                        onChange={(e) => {
                          setCustomerNew({ ...customerNew, name: e.target.value });
                          setCustomerAttempted(false);
                        }}
                        className="field h-11 rounded-xl text-sm"
                        placeholder={t("Nama", "Name")}
                        aria-required="true"
                        aria-invalid={(customerAttempted && !customerNew.name.trim()) || undefined}
                        data-invalid={(customerAttempted && !customerNew.name.trim()) || undefined}
                      />
                      <input inputMode="tel" value={customerNew.phone} onChange={(e) => setCustomerNew({ ...customerNew, phone: e.target.value })} className="field h-11 rounded-xl text-sm tabular-nums" placeholder={t("Nomor HP", "Phone number")} />
                      <button type="button" onClick={quickAddCustomer} aria-disabled={!customerNew.name.trim() || undefined} className="btn-accent min-h-[2.75rem] py-2 text-sm">
                        {t("Simpan pelanggan", "Save customer")}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCustomerNew(null);
                          setCustomerAttempted(false);
                        }}
                        className="btn-quiet min-h-[2.75rem] py-2 text-sm"
                      >
                        {t("Batal", "Cancel")}
                      </button>
                      <FormHint
                        className={`col-span-2 !mt-0 ${customerAttempted && !customerNew.name.trim() ? "!font-semibold !text-[color:var(--bad)]" : ""}`}
                        missing={!customerNew.name.trim() ? t("Isi nama pelanggan", "Enter customer name") : null}
                      />
                      {customerError && <p className="col-span-2 text-xs text-[color:var(--bad)]">{customerError}</p>}
                    </div>
                  ) : (
                    <div className="relative mt-1">
                      <input value={customerQuery} onChange={(e) => setCustomerQuery(e.target.value)} className="field h-11 rounded-xl text-sm" placeholder={t("Cari nama atau nomor HP", "Search name or phone")} />
                      {(customerMatches.length > 0 || customerQuery.trim().length >= 2) && (
                        <ul className="popover-panel absolute left-0 right-0 top-full mt-1 text-sm" style={{ position: "absolute" }}>
                          {customerMatches.map((m) => (
                            <li key={m.id}>
                              <button
                                type="button"
                                onClick={() => {
                                  setCustomer(m);
                                  setCustomerQuery("");
                                }}
                                className="flex min-h-[2.75rem] w-full items-center justify-between rounded-xl px-3 py-2 text-left hover:bg-[color:var(--row-hover)]"
                              >
                                <span className="truncate">{m.name}</span>
                                <span className="ink-soft ml-2 shrink-0 text-xs tabular-nums">{m.phone ?? ""}</span>
                              </button>
                            </li>
                          ))}
                          <li>
                            <button
                              type="button"
                              onClick={() => {
                                const q = customerQuery.trim();
                                setCustomerNew(/^[\d+\s-]+$/.test(q) ? { name: "", phone: q } : { name: q, phone: "" });
                              }}
                              className="ink-soft flex min-h-[2.75rem] w-full items-center rounded-xl px-3 py-2 text-left text-[13px] hover:bg-[color:var(--row-hover)]"
                            >
                              + {t("Pelanggan baru", "New customer")} &ldquo;{customerQuery.trim()}&rdquo;
                            </button>
                          </li>
                        </ul>
                      )}
                    </div>
                  )}
                </div>

                <div className="mt-3 grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="ink-soft text-[12.5px] font-medium">{t("Kode voucher", "Voucher code")}</span>
                    <input value={voucherCode} onChange={(e) => setVoucherCode(e.target.value.toUpperCase())} className="field mt-1 h-11 rounded-xl font-mono text-sm" placeholder={t("HEMAT5", "SAVE5")} />
                  </label>
                  <label className="block">
                    <span className="ink-soft text-[12.5px] font-medium">{t("Diskon struk (Rp)", "Bill discount (Rp)")}</span>
                    <div className="relative mt-1">
                      <span className="ink-soft pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs font-medium">Rp</span>
                      <MoneyInput value={billDiscount} onValue={setBillDiscount} className="field h-11 rounded-xl pl-8 text-sm font-medium" placeholder="0" />
                    </div>
                  </label>
                  {quote?.voucher_error && voucherCode.trim() && (
                    <p className="col-span-2 text-xs font-medium text-[color:var(--bad)]">{translateApiError(quote.voucher_error, lang)}</p>
                  )}
                  {needsPin && (() => {
                    const showPinError = blockedPay?.pin && pinInvalid;
                    return (
                    <label className="col-span-2 block">
                      <span className="ink-soft flex flex-wrap items-center gap-1.5 text-[12.5px] font-semibold">
                        <IconLock className={`h-3.5 w-3.5 ${showPinError ? "text-[color:var(--bad)]" : ""}`} />
                        {t("PIN pemilik / manajer untuk diskon", "Owner / manager PIN for discount")}
                        {managerPin.length < 4 && (
                          <span className={showPinError ? "font-semibold text-[color:var(--bad)]" : "font-normal"}>{t("· wajib", "· required")}</span>
                        )}
                      </span>
                      <input
                        ref={managerPinRef}
                        type="password"
                        inputMode="numeric"
                        value={managerPin}
                        onChange={(e) => setManagerPin(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                        className="field mt-1 h-11 rounded-xl text-base font-semibold tabular-nums tracking-[0.3em] placeholder:text-sm placeholder:font-normal placeholder:tracking-normal"
                        placeholder={t("Masukkan PIN", "Enter PIN")}
                        aria-required="true"
                        aria-invalid={showPinError || undefined}
                        data-invalid={showPinError || undefined}
                      />
                    </label>
                    );
                  })()}
                </div>

                {loyalty?.is_active && customer && customer.points_balance >= (loyalty.min_redeem_points || 1) && (
                  <label className="surface-inset mt-3 flex cursor-pointer items-center justify-between rounded-xl px-3 py-2.5 text-sm">
                    <span className="flex items-center gap-2">
                      <input type="checkbox" checked={usePoints} onChange={(e) => setUsePoints(e.target.checked)} />
                      {t("Pakai poin", "Use points")} <span className="ink-soft">({customer.points_balance} {t("poin", "pts")})</span>
                    </span>
                    {pointsAmount > 0 && <span className="font-semibold tabular-nums text-[color:var(--good)]">−{formatRupiah(pointsAmount)}</span>}
                  </label>
                )}
              </div>

              <div className="hairline-t flex flex-col px-6 py-4 md:border-t-0">
                <p className="ink-soft text-[12.5px] font-medium">{t("Cara bayar", "Payment method")}</p>
                <div className="segmented has-slide mt-1.5 flex w-full" role="group" aria-label={t("Cara bayar", "Payment method")}>
                  <SlideIndicator className="segmented-thumb" watch={`${payMode}-${orderType}-${isEn}`} />
                  {(
                    [
                      ...(orderType === "pickup" ? [["app", t("Via aplikasi", "Paid in app")]] : []),
                      ["cash", t("Tunai", "Cash")],
                      ["qris", "QRIS"],
                      ...(orderType === "pickup" ? [] : [["split", t("Tunai + QRIS", "Cash + QRIS")]]),
                    ] as [PayMode, string][]
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setPayMode(mode)}
                      aria-pressed={payMode === mode}
                      data-slide-active={payMode === mode || undefined}
                      className="segmented-item min-h-[2.875rem] flex-1 whitespace-nowrap px-3 text-[14px]"
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {payMode === "app" && (
                  <div className="surface-inset mt-4 rounded-2xl p-4 text-sm leading-relaxed">
                    <p className="font-semibold">{t("Sudah dibayar di aplikasi ojol", "Already paid in delivery app")}</p>
                    <p className="ink-soft mt-1">
                      {t(
                        "Uang ini ditagih ke aplikasinya dan tidak masuk ke laci kas tunai.",
                        "This settles with the delivery app and does not enter the cash drawer."
                      )}
                    </p>
                  </div>
                )}

                {payMode === "qris" && (
                  <div className="surface-inset mt-4 rounded-2xl p-4 text-center">
                    <p className="ink-soft text-[13px]">{t("Minta pelanggan memindai QRIS sebesar", "Ask customer to scan QRIS for")}</p>
                    <p className="mt-1 text-[28px] font-semibold tabular-nums tracking-[-0.02em]">{formatRupiah(qrisAmount)}</p>
                    <p className="ink-soft mt-2 text-xs leading-snug">
                      {t("Pastikan notifikasi dana masuk sudah muncul sebelum menekan Terima.", "Confirm the incoming payment notification before tapping Charge.")}
                    </p>
                  </div>
                )}

                {payMode === "split" && (
                  <div className="mt-4">
                    <div className="flex min-h-[2.75rem] items-center justify-between gap-2">
                      <label className="ink-soft text-[12.5px] font-medium" htmlFor="cash-part">
                        {t("Bagian tunai (sisanya QRIS)", "Cash portion (rest by QRIS)")}
                      </label>
                      {moneyDue >= 2000 && (
                        <button
                          type="button"
                          onClick={() => setCashPart(String(Math.round(moneyDue / 2 / 1000) * 1000))}
                          className="inline-flex min-h-[2.75rem] shrink-0 items-center rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3.5 text-[13px] font-semibold text-[color:var(--ink)] transition-colors hover:bg-[color:var(--surface-inset)] active:bg-[color:var(--row-press)]"
                        >
                          {t("Bagi 50 / 50", "Split 50 / 50")}
                        </button>
                      )}
                    </div>
                    <div className="relative mt-1.5">
                      <span className="ink-soft pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-lg font-medium">Rp</span>
                      <MoneyInput
                        id="cash-part"
                        value={cashPart}
                        onValue={setCashPart}
                        placeholder="0"
                        aria-required="true"
                        aria-invalid={showSplitError || undefined}
                        data-invalid={showSplitError || undefined}
                        className="field h-14 rounded-2xl pl-12 text-2xl font-semibold"
                      />
                    </div>
                    <div className="mt-3 overflow-hidden rounded-full bg-[color:var(--fill)]" style={{ height: "6px" }} aria-hidden>
                      <div className="h-full bg-[color:var(--accent-fill)] transition-[width] duration-150" style={{ width: `${splitPct}%` }} />
                    </div>
                    <div className="mt-2.5 grid grid-cols-2 gap-2 text-sm tabular-nums">
                      <div className="surface-inset rounded-xl px-3.5 py-2.5">
                        <p className="ink-soft text-[12px]">{t("Tunai", "Cash")}</p>
                        <p className="mt-0.5 text-[16px] font-semibold">{formatRupiah(cashAmount)}</p>
                      </div>
                      <div className="surface-inset rounded-xl px-3.5 py-2.5">
                        <p className="ink-soft text-[12px]">QRIS</p>
                        <p className="mt-0.5 text-[16px] font-semibold">{formatRupiah(Math.max(0, qrisAmount))}</p>
                      </div>
                    </div>
                    {!splitValid && cashPart !== "" && (
                      <p className={`mt-2 text-xs font-medium ${showSplitError ? "text-[color:var(--bad)]" : "ink-soft"}`}>
                        {t("Bagian tunai harus di antara 0 dan total.", "Cash portion must be between 0 and the total.")}
                      </p>
                    )}
                  </div>
                )}

                {payMode === "cash" && cashAmount > 0 && (
                  <div className="mt-4">
                    <div className="flex min-h-[2.75rem] items-center justify-between gap-2">
                      <label className="ink-soft text-[12.5px] font-medium" htmlFor="tendered">
                        {t("Uang diterima", "Cash tendered")}{" "}
                        <span className="font-normal">{t("(opsional)", "(optional)")}</span>
                      </label>
                      {tendered && (
                        <button
                          type="button"
                          onClick={() => setTendered("")}
                          className="ink-soft -mr-2 inline-flex min-h-[2.75rem] shrink-0 items-center rounded-xl px-3 text-[13px] font-semibold transition-colors hover:bg-[color:var(--row-hover)] hover:text-[color:var(--ink)] active:bg-[color:var(--row-press)]"
                        >
                          {t("Hapus", "Clear")}
                        </button>
                      )}
                    </div>
                    <div className="relative mt-1.5">
                      <span className="ink-soft pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-lg font-medium">Rp</span>
                      <MoneyInput
                        id="tendered"
                        value={tendered}
                        onValue={setTendered}
                        placeholder={formatRupiah(cashAmount).replace(/^-?Rp\s*/, "")}
                        className="field h-14 rounded-2xl pl-12 text-2xl font-semibold tabular-nums"
                        aria-invalid={showCashError || undefined}
                        data-invalid={showCashError || undefined}
                      />
                    </div>
                    <div className="mt-2.5 grid grid-cols-2 gap-2" role="group" aria-label={t("Uang diterima", "Cash tendered")}>
                      {cashOptions.map((v) => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => setTendered(String(v))}
                          aria-pressed={tenderedValue === v}
                          style={quickCashStyle(v, cashAmount)}
                          className="choice-chip pos-cash-chip tabular-nums"
                        >
                          {v === cashAmount ? t("Uang pas", "Exact") : formatRupiah(v, lang)}
                        </button>
                      ))}
                    </div>

                    {changeDue > 0 ? (
                      <div className="mt-3.5 rounded-2xl px-4 py-3" style={{ background: "var(--good-bg)" }} role="status">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-[13px] font-semibold" style={{ color: "var(--good)" }}>
                            {t("Kembalian", "Change")}
                          </span>
                          <span className="text-[26px] font-semibold leading-none tabular-nums tracking-[-0.02em] text-[color:var(--ink)]">
                            {formatRupiah(changeDue)}
                          </span>
                        </div>
                        {changeParts.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1" aria-label={t("Pecahan kembalian", "Change breakdown")}>
                            {changeParts.map((cp, i) => (
                              <span
                                key={i}
                                className="inline-flex rounded-md px-2 py-0.5 text-[12px] font-semibold tabular-nums"
                                style={{
                                  background: cp.token ? `var(--idr-${cp.token}-bg)` : "var(--surface)",
                                  color: cp.token ? `var(--idr-${cp.token}-fg)` : "var(--ink)",
                                  boxShadow: `inset 0 0 0 1px ${cp.token ? `var(--idr-${cp.token}-bd)` : "var(--border)"}`,
                                }}
                              >
                                {cp.count}× {cp.label}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : tendered !== "" && tenderedValue === cashAmount ? (
                      <p className="mt-3 rounded-xl px-3.5 py-2 text-center text-[13px] font-semibold" style={{ background: "var(--good-bg)", color: "var(--good)" }} role="status">
                        {t("Uang pas — tidak ada kembalian", "Exact cash — no change due")}
                      </p>
                    ) : tenderedShort ? (
                      <p
                        className={`mt-3 rounded-xl px-3.5 py-2 text-center text-[13px] ${showCashError ? "font-semibold" : "surface-inset ink-soft font-medium"}`}
                        style={showCashError ? { background: "var(--bad-bg)", color: "var(--bad)" } : undefined}
                        role="status"
                      >
                        {t("Kurang", "Short by")} {formatRupiah(cashAmount - tenderedValue)}
                      </p>
                    ) : null}
                  </div>
                )}
              </div>
            </div>

            {/* Pinned footer — never scrolls or fades behind the edge mask */}
            <footer className="hairline-t px-6 pb-4 pt-3.5">
              {payError && (
                <p role="alert" className="notice notice-bad mb-3 text-sm">
                  {payError}
                </p>
              )}
              <div className="flex gap-2.5">
                {/* Not "Kembali": on a payment screen that word is the change handed back. */}
                <button type="button" onClick={() => setPaying(false)} disabled={busy} className="btn-quiet min-h-[3.375rem] px-6 text-[15px]">
                  {t("Ubah pesanan", "Edit order")}
                </button>
                <button
                  type="button"
                  onClick={confirmPay}
                  disabled={busy}
                  aria-disabled={!!payMissing || undefined}
                  className="btn-accent min-h-[3.375rem] flex-1 text-[17px]"
                >
                  {busy ? t("Memproses…", "Processing…") : `${t("Terima", "Charge")} ${formatRupiah(moneyDue)}`}
                </button>
              </div>
              <FormHint missing={payMissing} className={showPayHintError ? "!font-semibold !text-[color:var(--bad)]" : ""} />
            </footer>
          </div>
        </div>
        );
      })()}

      {shiftSheet && (() => {
        const isOpenMode = shiftSheet === "open";
        const expected = Number(shift?.expected_cash ?? 0);
        const counted = shiftAmount === "" ? null : Number(shiftAmount);
        const liveVariance = counted !== null ? counted - expected : null;
        const floatPresets = [0, 100000, 300000, 500000];
        return (
        <div className="sheet-scrim" onClick={() => !busy && setShiftSheet(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="shift-sheet-title" className="sheet-panel max-h-[min(92dvh,720px)] sm:max-w-[30rem]" onClick={(e) => e.stopPropagation()}>
            <header className="hairline-b flex items-start justify-between gap-3 px-6 py-4">
              <div>
                <h2 id="shift-sheet-title" className="text-[20px] font-semibold leading-tight tracking-[-0.015em]">
                  {isOpenMode ? t("Buka shift", "Open shift") : t("Tutup shift", "Close shift")}
                </h2>
                <p className="ink-soft mt-0.5 text-sm">
                  {isOpenMode
                    ? t("Hitung modal awal yang ada di laci kasir.", "Count the opening cash float in the drawer.")
                    : `${businessName} · ${staffName}`}
                </p>
              </div>
              <button type="button" onClick={() => !busy && setShiftSheet(null)} aria-label={t("Tutup", "Close")} className="icon-btn -mr-1.5 -mt-1 h-11 w-11 shrink-0 rounded-full">
                <IconClose className="h-5 w-5" />
              </button>
            </header>

            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              {!isOpenMode && shift && (
                <>
                  {openOrders.length > 0 && (
                    <div className="notice notice-warn mb-3.5 text-[13.5px] leading-snug" role="alert">
                      <p className="font-semibold">
                        {isEn
                          ? `${openOrders.length} unpaid ${openOrders.length === 1 ? "order" : "orders"} still open`
                          : `Masih ada ${openOrders.length} pesanan belum dibayar`}
                      </p>
                      <p className="mt-1">
                        {openOrders
                          .slice(0, 4)
                          .map((o) => orderHeading(o, lang).main)
                          .join(", ")}
                        {openOrders.length > 4 ? `, +${openOrders.length - 4} ${t("lagi", "more")}` : ""}.{" "}
                        {t(
                          "Uangnya belum masuk laci. Pesanan ini tetap tersimpan dan terbawa ke shift berikutnya — pastikan memang belum dibayar sebelum menutup.",
                          "Their cash is not in the drawer yet. They stay open into the next shift — confirm they are genuinely unpaid before closing."
                        )}
                      </p>
                    </div>
                  )}
                  <dl className="surface-inset space-y-1.5 rounded-2xl px-4 py-3 text-sm">
                    <Row label={t("Modal awal", "Opening float")} value={formatRupiah(shift.opening_float)} />
                    <div className="flex justify-between gap-3">
                      <dt className="ink-soft">{t("Penjualan tunai", "Cash sales")}</dt>
                      <dd className="font-medium tabular-nums" style={{ color: "var(--good)" }}>+{formatRupiah(shift.cash_sales)}</dd>
                    </div>
                    {Number(shift.cash_refunds) > 0 && (
                      <div className="flex justify-between gap-3">
                        <dt className="ink-soft">{t("Refund tunai", "Cash refunds")}</dt>
                        <dd className="font-medium tabular-nums" style={{ color: "var(--bad)" }}>−{formatRupiah(shift.cash_refunds)}</dd>
                      </div>
                    )}
                    {Number(shift.cash_in) > 0 && (
                      <div className="flex justify-between gap-3">
                        <dt className="ink-soft">{t("Kas masuk", "Cash in")}</dt>
                        <dd className="font-medium tabular-nums" style={{ color: "var(--good)" }}>+{formatRupiah(shift.cash_in)}</dd>
                      </div>
                    )}
                    {Number(shift.cash_out) > 0 && (
                      <div className="flex justify-between gap-3">
                        <dt className="ink-soft">{t("Kas keluar", "Cash out")}</dt>
                        <dd className="font-medium tabular-nums" style={{ color: "var(--bad)" }}>−{formatRupiah(shift.cash_out)}</dd>
                      </div>
                    )}
                    <div className="hairline-t flex justify-between pt-2 text-[15px] font-semibold">
                      <dt>{t("Kas seharusnya", "Expected cash")}</dt>
                      <dd className="tabular-nums">{formatRupiah(expected)}</dd>
                    </div>
                  </dl>
                </>
              )}

              <div className={!isOpenMode ? "mt-4" : ""}>
                <label htmlFor="shift-amount" className="ink-soft block text-[13px] font-medium">
                  {isOpenMode ? t("Modal awal di laci", "Opening drawer float") : t("Uang dihitung di laci", "Cash counted in drawer")}
                </label>
                <div className="relative mt-1.5">
                  <span className="ink-soft pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-lg font-medium">Rp</span>
                  <MoneyInput
                    id="shift-amount"
                    autoFocus
                    value={shiftAmount}
                    onValue={(v) => {
                      setShiftAmount(v);
                      setShiftAttempted(false);
                    }}
                    className="field h-14 rounded-2xl pl-12 text-2xl font-semibold tabular-nums"
                    placeholder="0"
                    aria-required="true"
                    aria-invalid={(shiftAttempted && shiftAmount === "") || undefined}
                    data-invalid={(shiftAttempted && shiftAmount === "") || undefined}
                  />
                </div>
              </div>

              {isOpenMode && (
                <div className="mt-2.5 grid grid-cols-4 gap-1.5" role="group" aria-label={t("Pilihan cepat modal awal", "Quick opening float")}>
                  {floatPresets.map((v) => (
                    <button
                      key={v}
                      type="button"
                      aria-pressed={shiftAmount === String(v)}
                      onClick={() => {
                        setShiftAmount(String(v));
                        setShiftAttempted(false);
                      }}
                      className="choice-chip min-h-[2.75rem] justify-center px-2 text-[12.5px] tabular-nums"
                    >
                      {v === 0 ? "Rp 0" : formatRupiah(v, lang)}
                    </button>
                  ))}
                </div>
              )}

              {!isOpenMode && liveVariance !== null && (
                <div
                  className="mt-3 flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm font-semibold tabular-nums"
                  style={{
                    background: liveVariance === 0 ? "var(--good-bg)" : liveVariance < 0 ? "var(--bad-bg)" : "var(--warn-bg)",
                    color: liveVariance === 0 ? "var(--good)" : liveVariance < 0 ? "var(--bad)" : "var(--warn)",
                  }}
                  role="status"
                >
                  <span>
                    {liveVariance === 0
                      ? t("Selisih · Pas", "Variance · Exact")
                      : liveVariance < 0
                        ? t("Selisih · Kurang", "Variance · Short")
                        : t("Selisih · Lebih", "Variance · Over")}
                  </span>
                  <span>
                    {liveVariance > 0 ? "+" : ""}
                    {formatRupiah(liveVariance)}
                  </span>
                </div>
              )}

              {!isOpenMode && (
                <div className="mt-3">
                  <button
                    type="button"
                    aria-expanded={showCounter}
                    onClick={() => setShowCounter((v) => !v)}
                    className="flex min-h-[2.75rem] w-full items-center justify-between rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3.5 py-2 text-[13.5px] font-medium transition-colors hover:bg-[color:var(--surface-inset)]"
                  >
                    <span>{t("Hitung per pecahan uang", "Count by banknote denomination")}</span>
                    <IconChevronDown className={`ink-soft h-4 w-4 transition-transform ${showCounter ? "rotate-180" : ""}`} />
                  </button>
                  {showCounter && (
                    <div className="surface-inset mt-2 space-y-1.5 rounded-2xl p-2.5">
                      {IDR_NOTES.map((d) => {
                        const qty = noteCounts[d.value] ?? 0;
                        return (
                          <div key={d.value} className="flex items-center justify-between gap-2 rounded-xl bg-[color:var(--surface)] px-2.5 py-1.5">
                            <span
                              className="inline-flex w-16 shrink-0 justify-center rounded-md px-2 py-1 text-[13px] font-semibold tabular-nums"
                              style={{
                                background: d.token ? `var(--idr-${d.token}-bg)` : "var(--fill)",
                                color: d.token ? `var(--idr-${d.token}-fg)` : "var(--ink)",
                                boxShadow: d.token ? `inset 0 0 0 1px var(--idr-${d.token}-bd)` : undefined,
                              }}
                            >
                              {isEn ? d.enLabel : d.idLabel}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => updateNoteCount(d.value, qty - 1)}
                                disabled={qty <= 0}
                                aria-label={t(`Kurangi lembar ${d.idLabel}`, `Decrease ${d.enLabel} notes`)}
                                className="surface-inset h-12 w-12 rounded-xl text-xl font-semibold transition-colors hover:bg-[color:var(--fill)] active:bg-[color:var(--row-press)] disabled:opacity-30"
                              >
                                −
                              </button>
                              <input
                                type="text"
                                inputMode="numeric"
                                value={qty === 0 ? "" : String(qty)}
                                placeholder="0"
                                onChange={(e) => updateNoteCount(d.value, Number(e.target.value.replace(/\D/g, "")))}
                                aria-label={t(`Jumlah lembar ${d.idLabel}`, `Count of ${d.enLabel} notes`)}
                                className="field h-12 w-14 rounded-xl px-1 text-center text-base font-semibold tabular-nums"
                              />
                              <button
                                type="button"
                                onClick={() => updateNoteCount(d.value, qty + 1)}
                                aria-label={t(`Tambah lembar ${d.idLabel}`, `Increase ${d.enLabel} notes`)}
                                className="surface-inset h-12 w-12 rounded-xl text-xl font-semibold transition-colors hover:bg-[color:var(--fill)] active:bg-[color:var(--row-press)]"
                              >
                                +
                              </button>
                            </div>
                            <span className="ink-soft w-24 shrink-0 text-right text-[12.5px] font-medium tabular-nums">
                              {qty > 0 ? formatRupiah(qty * d.value) : "—"}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <input
                    value={shiftNote}
                    onChange={(e) => setShiftNote(e.target.value)}
                    className="field mt-3 h-11 rounded-xl text-sm"
                    placeholder={t("Catatan penutupan (opsional)", "Closing notes (optional)")}
                  />
                </div>
              )}

              {shiftError && <p className="notice notice-bad mt-3 text-sm">{shiftError}</p>}
            </div>

            <footer className="hairline-t px-6 pb-5 pt-3.5">
              <div className="flex gap-2.5">
                <button type="button" onClick={() => setShiftSheet(null)} className="btn-quiet min-h-[3.125rem] flex-1">
                  {t("Batal", "Cancel")}
                </button>
                <button
                  type="button"
                  onClick={submitShift}
                  disabled={busy}
                  aria-disabled={!!shiftMissing || undefined}
                  className="btn-accent min-h-[3.125rem] flex-1"
                >
                  {isOpenMode
                    ? t("Buka shift", "Open shift")
                    : openOrders.length > 0
                      ? t("Tetap tutup shift", "Close shift anyway")
                      : t("Tutup shift", "Close shift")}
                </button>
              </div>
              <FormHint missing={shiftMissing} className={shiftAttempted ? "!font-semibold !text-[color:var(--bad)]" : ""} />
            </footer>
          </div>
        </div>
        );
      })()}

      {shiftGate && (
        <div className="sheet-scrim z-[80] items-center p-4" role="dialog" aria-modal="true" aria-labelledby="shift-gate-title">
          <div className="glass-card pos-pane w-full max-w-[29rem] overflow-hidden">
            <div className="hairline-b flex items-center justify-between gap-3 px-6 py-4">
              <h2 id="shift-gate-title" className="text-[22px] font-semibold leading-tight tracking-[-0.02em]">
                {t("Buka shift dulu", "Open shift first")}
              </h2>
              <span className="pill-quiet shrink-0">{staffName}</span>
            </div>
            <div className="px-6 pb-6 pt-4">
              <p className="ink-soft text-[14.5px] leading-relaxed">
                {t(
                  "Hitung uang di laci, lalu isi modal awalnya. Penjualan baru bisa diterima setelah shift dibuka.",
                  "Count the cash in the drawer and enter the opening float. Sales can only be taken once a shift is open."
                )}
              </p>
              <label className="mt-4 block">
                <span className="ink-soft text-[13px] font-medium">{t("Modal awal di laci", "Opening drawer float")}</span>
                <div className="relative mt-1.5">
                  <span className="ink-soft pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-lg font-medium">Rp</span>
                  <MoneyInput
                    id="shift-gate-amount"
                    autoFocus
                    value={shiftAmount}
                    onValue={(v) => {
                      setShiftAmount(v);
                      setShiftAttempted(false);
                    }}
                    onKeyDown={(e) => e.key === "Enter" && void openShiftNow()}
                    className="field h-14 rounded-2xl pl-12 text-2xl font-semibold tabular-nums"
                    placeholder="0"
                    aria-required="true"
                    aria-invalid={(shiftAttempted && shiftAmount === "") || undefined}
                    data-invalid={(shiftAttempted && shiftAmount === "") || undefined}
                  />
                </div>
              </label>
              <div className="mt-2.5 grid grid-cols-4 gap-1.5" role="group" aria-label={t("Pilihan cepat modal awal", "Quick opening float")}>
                {[0, 100000, 300000, 500000].map((v) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={shiftAmount === String(v)}
                    onClick={() => {
                      setShiftAmount(String(v));
                      setShiftAttempted(false);
                    }}
                    className="choice-chip min-h-[2.75rem] justify-center px-2 text-[12.5px] tabular-nums"
                  >
                    {v === 0 ? "Rp 0" : formatRupiah(v, lang)}
                  </button>
                ))}
              </div>
              {shiftError && <p className="notice notice-bad mt-3 text-sm">{shiftError}</p>}
              <button
                type="button"
                onClick={() => void openShiftNow()}
                disabled={busy}
                aria-disabled={shiftAmount === "" || undefined}
                className="btn-accent mt-5 min-h-[3.25rem] w-full text-base"
              >
                {busy ? t("Membuka…", "Opening…") : t("Buka shift", "Open shift")}
              </button>
              <FormHint
                missing={shiftAmount === "" ? t("Isi modal awal — tulis 0 kalau laci kosong", "Enter opening float — type 0 if drawer is empty") : null}
                className={shiftAttempted ? "!font-semibold !text-[color:var(--bad)]" : ""}
              />
              <button
                type="button"
                onClick={onLock}
                className="ink-soft mt-3 flex min-h-[2.75rem] w-full items-center justify-center gap-1.5 rounded-xl text-sm font-medium transition-colors hover:bg-[color:var(--row-hover)] hover:text-[color:var(--ink)]"
              >
                <IconLock className="h-4 w-4" /> {t(`Bukan ${staffName}? Kunci kasir`, `Not ${staffName}? Lock POS`)}
              </button>
            </div>
          </div>
        </div>
      )}

      {shiftResult && (() => {
        const v = Number(shiftResult.variance ?? 0);
        const exact = v === 0;
        const short = v < 0;
        return (
        <div className="sheet-scrim" onClick={() => setShiftResult(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="shift-result-title" className="sheet-panel block overflow-hidden sm:max-w-[25rem]" onClick={(e) => e.stopPropagation()}>
            <div className="px-6 py-5" style={{ background: exact ? "var(--good-bg)" : short ? "var(--bad-bg)" : "var(--warn-bg)" }}>
              <div className="flex items-center justify-between gap-2">
                <h2 id="shift-result-title" className="text-[20px] font-semibold tracking-[-0.015em]">{t("Shift ditutup", "Shift closed")}</h2>
                <span className={`pos-result-pill ${exact ? "pill-good" : short ? "pill-bad" : "pill-warn"}`}>
                  {exact ? t("Pas", "Exact") : short ? t("Kurang", "Short") : t("Lebih", "Over")}
                </span>
              </div>
              <p className="ink-soft mt-0.5 text-sm">{shiftResult.staff_name}</p>
              <p
                className="mt-3 text-[30px] font-semibold leading-none tabular-nums tracking-[-0.025em]"
                style={{ color: exact ? "var(--good)" : short ? "var(--bad)" : "var(--warn)" }}
              >
                {v > 0 ? "+" : ""}
                {formatRupiah(v)}
              </p>
              <p className="ink-soft mt-1 text-xs">{t("Selisih kas", "Cash variance")}</p>
            </div>
            <div className="px-6 pb-6 pt-4">
              <dl className="surface-inset space-y-2 rounded-2xl px-4 py-3 text-sm">
                <Row label={t("Kas seharusnya", "Expected cash")} value={formatRupiah(shiftResult.expected_cash ?? 0)} />
                <Row label={t("Uang dihitung", "Counted cash")} value={formatRupiah(shiftResult.counted_cash ?? 0)} />
              </dl>
              <button type="button" onClick={() => setShiftResult(null)} className="btn-accent mt-5 min-h-[3.125rem] w-full text-base">
                {t("Oke", "OK")}
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {cashSheet && (
        <div className="sheet-scrim" onClick={() => !busy && setCashSheet(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="cash-sheet-title" className="sheet-panel max-h-[min(92dvh,680px)] sm:max-w-[29rem]" onClick={(e) => e.stopPropagation()}>
            <header className="hairline-b flex items-start justify-between gap-3 px-6 py-4">
              <div>
                <h2 id="cash-sheet-title" className="text-[20px] font-semibold leading-tight tracking-[-0.015em]">{t("Kas masuk / keluar", "Cash in / out")}</h2>
                <p className="ink-soft mt-0.5 text-sm">{t("Uang laci di luar penjualan. Semua masuk pembukuan.", "Drawer cash outside sales. Every entry posts to the ledger.")}</p>
              </div>
              <button type="button" onClick={() => !busy && setCashSheet(false)} aria-label={t("Tutup", "Close")} className="icon-btn -mr-1.5 -mt-1 h-11 w-11 shrink-0 rounded-full">
                <IconClose className="h-5 w-5" />
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    ["petty_cash", t("Kas keluar (beli kecil)", "Petty cash out"), "out"],
                    ["cash_in", t("Kas masuk", "Cash in"), "in"],
                    ["supplier_payment", t("Bayar supplier", "Pay supplier"), "out"],
                    ["bank_drop", t("Setor ke bank", "Bank drop"), "out"],
                  ] as [CashKind, string, "in" | "out"][]
                ).map(([kind, label, dir]) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => setCashKind(kind)}
                    aria-pressed={cashKind === kind}
                    className="pos-type-btn justify-start gap-2 px-3.5 text-left"
                  >
                    {dir === "in" ? <IconArrowDown className="h-4 w-4 shrink-0 opacity-80" /> : <IconArrowUp className="h-4 w-4 shrink-0 opacity-80" />}
                    <span className="truncate">{label}</span>
                  </button>
                ))}
              </div>
              <label className="mt-4 block">
                <span className="ink-soft text-[13px] font-medium">{t("Jumlah", "Amount")}</span>
                <div className="relative mt-1.5">
                  <span className="ink-soft pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-lg font-medium">Rp</span>
                  <MoneyInput
                    id="cash-amount"
                    autoFocus
                    value={cashInput}
                    onValue={setCashInput}
                    className="field h-14 rounded-2xl pl-12 text-2xl font-semibold tabular-nums"
                    placeholder="0"
                    aria-required="true"
                    aria-invalid={(cashAttempted && !(Number(cashInput || 0) > 0)) || undefined}
                    data-invalid={(cashAttempted && !(Number(cashInput || 0) > 0)) || undefined}
                  />
                </div>
              </label>
              <label className="mt-3 block">
                <span className="ink-soft text-[13px] font-medium">{t("Keterangan", "Reason")}</span>
                <input
                  ref={cashReasonRef}
                  value={cashReason}
                  onChange={(e) => setCashReason(e.target.value)}
                  className="field mt-1.5 h-11 rounded-xl text-sm"
                  placeholder={cashKind === "petty_cash" ? t("Beli apa? (mis. es batu)", "What was bought? (e.g. ice cubes)") : t("Alasan", "Reason")}
                  aria-required="true"
                  aria-invalid={(cashAttempted && !cashReason.trim()) || undefined}
                  data-invalid={(cashAttempted && !cashReason.trim()) || undefined}
                />
              </label>
              {cashKind === "petty_cash" && (
                <div className="mt-3">
                  <span className="ink-soft text-[12.5px] font-medium">{t("Kategori", "Category")}</span>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {(
                      [
                        ["bahan baku", t("Bahan baku", "Ingredients")],
                        ["operasional", t("Operasional", "Operations")],
                        ["lainnya", t("Lainnya", "Other")],
                      ] as const
                    ).map(([cat, label]) => (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setCashCategory(cat)}
                        aria-pressed={cashCategory === cat}
                        className="choice-chip min-h-[2.75rem] px-3.5 text-[13px]"
                      >
                        {label}
                      </button>
                    ))}
                  </div>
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
              {cashError && <p className="notice notice-bad mt-3 text-sm">{cashError}</p>}
            </div>
            <footer className="hairline-t px-6 pb-5 pt-3.5">
              <div className="flex gap-2.5">
                <button type="button" onClick={() => setCashSheet(false)} className="btn-quiet min-h-[3.125rem] flex-1">
                  {t("Batal", "Cancel")}
                </button>
                <button
                  type="button"
                  onClick={submitCash}
                  disabled={busy}
                  aria-disabled={!!cashMissing || undefined}
                  className="btn-accent min-h-[3.125rem] flex-1"
                >
                  {t("Catat", "Record")}
                </button>
              </div>
              <FormHint missing={cashMissing} className={cashAttempted ? "!font-semibold !text-[color:var(--bad)]" : ""} />
            </footer>
          </div>
        </div>
      )}

      {voiding && (
        <div className="sheet-scrim z-[60]" onClick={() => !busy && setVoiding(null)}>
          <div role="dialog" aria-modal="true" aria-label={t("Batalkan item", "Void item")} className="sheet-panel block px-6 pb-6 pt-5 sm:max-w-md" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-[19px] font-semibold tracking-[-0.015em]">{t("Batalkan", "Void")} {voiding.title}</h2>
            <p className="ink-soft mt-1 text-sm">
              {t(
                "Sudah dikirim. Bar/dapur menerima slip BATAL dengan alasan di bawah; tagihan berkurang.",
                "Already sent. Bar/kitchen gets a VOID slip with the reason below; the bill updates."
              )}
            </p>
            {voiding.max > 1 && (
              <div className="mt-4 flex items-center justify-between">
                <span className="text-sm font-medium">{t("Jumlah dibatalkan", "Quantity to void")}</span>
                <div className="surface-inset flex items-center rounded-xl p-0.5">
                  <button type="button" onClick={() => setVoiding({ ...voiding, qty: Math.max(1, voiding.qty - 1) })} className="h-11 w-11 rounded-[10px] text-lg" aria-label={t("Kurangi", "Decrease")}>
                    −
                  </button>
                  <span className="w-8 text-center text-sm font-semibold tabular-nums">{voiding.qty}</span>
                  <button type="button" onClick={() => setVoiding({ ...voiding, qty: Math.min(voiding.max, voiding.qty + 1) })} className="h-11 w-11 rounded-[10px] text-lg" aria-label={t("Tambah", "Increase")}>
                    +
                  </button>
                </div>
              </div>
            )}
            <div className="mt-4">
              <span className="ink-soft text-[13px] font-medium">{t("Alasan", "Reason")}</span>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {(isEn ? ["Wrong size", "Guest cancelled", "Wrong item"] : ["Salah ukuran", "Tamu tidak jadi", "Salah pesan"]).map((r) => (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={voiding.reason === r}
                    onClick={() => setVoiding({ ...voiding, reason: r, error: null })}
                    className="choice-chip min-h-[2.75rem] px-3 text-[13px]"
                  >
                    {r}
                  </button>
                ))}
              </div>
              <input
                ref={voidReasonRef}
                autoFocus
                value={voiding.reason}
                onChange={(e) => setVoiding({ ...voiding, reason: e.target.value.slice(0, 200), error: null })}
                className="field mt-2 h-11 rounded-xl text-sm"
                placeholder={t("Atau tulis alasan lain…", "Or enter another reason…")}
                aria-label={t("Alasan", "Reason")}
                aria-required="true"
                aria-invalid={Boolean(voiding.error && !voiding.reason.trim()) || undefined}
                data-invalid={Boolean(voiding.error && !voiding.reason.trim()) || undefined}
              />
            </div>
            {voiding.error && <p className="notice notice-bad mt-3 text-sm">{voiding.error}</p>}
            <div className="mt-5 flex gap-2.5">
              <button type="button" onClick={() => setVoiding(null)} disabled={busy} className="btn-quiet min-h-[3.125rem] flex-1">
                {t("Kembali", "Back")}
              </button>
              <button
                type="button"
                onClick={() => void submitVoid()}
                disabled={busy || dirty}
                aria-disabled={!voiding.reason.trim() || undefined}
                className="pos-btn-danger-solid min-h-[3.125rem] flex-1"
              >
                {t(`Batalkan ${voiding.qty} item`, `Void ${voiding.qty} ${voiding.qty === 1 ? "item" : "items"}`)}
              </button>
            </div>
            <FormHint
              missing={
                !voiding.reason.trim()
                  ? t("Tulis alasannya", "Enter a reason")
                  : dirty
                    ? t("Simpan atau kirim perubahan lain dulu", "Save or send other changes first")
                    : null
              }
            />
          </div>
        </div>
      )}

      {conflict && (
        <div className="sheet-scrim z-[60]" onClick={() => setConflict(null)}>
          <div role="dialog" aria-modal="true" aria-label={t("Meja sudah punya tagihan", "Table already has an open bill")} className="sheet-panel block px-6 pb-8 pt-5 sm:max-w-sm" onClick={(e) => e.stopPropagation()}>
            <p className="text-[19px] font-semibold tracking-[-0.015em]">{t("Meja ini sudah punya tagihan", "This table already has a bill")}</p>
            <p className="ink-soft mt-1 text-sm">{conflict.message}</p>
            <div className="mt-5 space-y-2">
              <button onClick={() => void joinExistingBill()} className="btn-accent w-full py-3">
                {ctx.kind === "new" && cart.length
                  ? t(`Tambahkan ${count} item ke tagihan itu`, `Add ${count} ${count === 1 ? "item" : "items"} to that bill`)
                  : t("Buka tagihan itu", "Open that bill")}
              </button>
              <button onClick={() => setConflict(null)} className="btn-quiet w-full py-3">
                {t("Ganti nomor meja", "Change table number")}
              </button>
            </div>
          </div>
        </div>
      )}

      {flash && (() => {
        const flashChange = flash.payments.reduce(
          (n, p) => n + (p.tendered && Number(p.tendered) > Number(p.amount) ? Number(p.tendered) - Number(p.amount) : 0),
          0
        );
        return (
        <div
          className={`pointer-events-none fixed inset-x-0 bottom-24 z-40 flex justify-center px-4 lg:inset-x-auto lg:left-auto lg:right-[max(1.75rem,calc((100vw-1440px)/2+1.75rem))] lg:w-[348px] lg:px-0 xl:w-[388px] ${
            view === "new" ? "lg:bottom-[10.75rem]" : "lg:bottom-6"
          }`}
          role="status"
        >
          <div
            className="dock pointer-events-auto flex w-full max-w-2xl animate-scale-in flex-col gap-2 rounded-2xl px-3.5 py-2.5"
            style={{ border: "1px solid color-mix(in srgb, var(--good) 28%, var(--border))" }}
          >
            <div className="flex items-start gap-2.5">
              <span className="paid-check mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white" style={{ background: "var(--good)" }}>
                <IconCheck className="h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <p className="truncate text-[15px] font-semibold leading-snug tabular-nums">
                    {t("Pesanan", "Order")} {flash.order_no}
                    {flash.batch_no ? ` · ${t("Tambahan", "Add-on")} ${flash.batch_no}` : ""} · {formatRupiah(flash.total)}
                  </p>
                  <span className="pill-good">{t("Lunas", "Paid")}</span>
                </div>
                <p className="ink-soft mt-0.5 text-[12px] leading-snug">
                  {flash.payments.map((p) => `${paymentLabel(p, lang)} ${formatRupiah(p.amount)}`).join(" + ")}
                  {" · "}
                  {flash.paper}
                </p>
              </div>
              <button type="button" onClick={() => setFlash(null)} className="icon-btn ink-soft -mr-1.5 -mt-1 h-11 w-11 shrink-0 rounded-full" aria-label={t("Tutup", "Close")}>
                <IconClose className="h-5 w-5" />
              </button>
            </div>
            <div className="flex items-center justify-between gap-2 pl-[2.875rem]">
              {flashChange > 0 ? (
                <span className="pill-quiet tabular-nums">
                  {t("Kembalian", "Change")} {formatRupiah(flashChange)}
                </span>
              ) : (
                <span />
              )}
              <button type="button" onClick={() => void printReceiptOf(flash.id)} className="btn-quiet min-h-[2.75rem] shrink-0 px-4 py-2 text-sm">
                <IconPrinter className="h-4 w-4" /> {t("Struk", "Receipt")}
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {receiptAsk && (
        <ReceiptChoiceSheet
          orderId={receiptAsk.id}
          token={token}
          title={receiptAsk.title}
          amount={receiptAsk.amount}
          change={receiptAsk.change}
          whatsappLive={!!config?.whatsapp_receipts}
          onDone={(message) => {
            setReceiptAsk(null);
            if (message) showToast(message);
            void printQueue.load();
          }}
        />
      )}

      {toast && (
        <div
          className={`pointer-events-none fixed inset-x-0 bottom-6 z-[70] flex justify-center px-4 lg:inset-x-auto lg:left-auto lg:right-[max(1.75rem,calc((100vw-1440px)/2+1.75rem))] lg:max-w-[388px] lg:justify-end lg:px-0 ${
            view === "new" && !flash ? "lg:bottom-[10.75rem]" : "lg:bottom-6"
          }`}
          role="status"
          aria-live="polite"
        >
          <p className="dock animate-scale-in rounded-full border border-[color:var(--border)] px-4 py-2.5 text-sm font-medium">{toast}</p>
        </div>
      )}

      {printSheet && (
        <PrintQueueSheet token={token} queue={printQueue} onClose={() => setPrintSheet(false)} onBrowserPrint={setBrowserJob} onPreview={setPreviewJob} />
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

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="ink-soft">{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}
