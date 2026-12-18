"use client";

import { FormHint } from "@/components/FormHint";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { formatRupiah } from "@/lib/format";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { Figure, SlideIndicator } from "@/components/motion";
import { BrandMark } from "@/components/ui";
import { useSectionSpy } from "@/components/SectionIndex";
import { ProductPicker } from "@/components/ProductPicker";
import { IconCheck, IconChevronLeft, IconChevronRight, IconClose, IconNote, IconPlus, IconSearch } from "@/components/icons";
import { IconMinus, IconTrash } from "./menuIcons";
import {
  displayName,
  freshSelection,
  identityKey,
  isQuickAdd,
  selectedModifiers,
  selectedVariant,
  type Modifier,
  type ModifierGroup,
  type Selection,
  type Variant,
} from "@/lib/choices";
import { groupByCategory, newRef, taxLineLabel } from "@/lib/pos";

// The QR menu (M11-T1, svc-8, bill-2): the customer's side of the same system.
// A guest scans the code on the table, chooses, sees the real total, and sends.
// Nothing is charged here. Dine-in: the order joins the table's open bill, the
// cashier confirms it and sends it to the Bar/Dapur, staff bring the nota to the
// table, and the table pays at the counter before leaving; the guest can add
// another round from here. Takeaway: pay at the counter, then it is made. The
// page says only what is known: waiting for the cashier, sent, paid. The order
// is kept by the server; the phone keeps only its id and its private key.

type MenuItem = {
  id: string;
  name: string;
  unit: string;
  sell_price: string;
  available: boolean;
  made_to_order: boolean;
  menu_category?: string | null; // till-10: the section it is listed under
  variants: Variant[];
  modifier_groups: ModifierGroup[];
};
type Menu = { business_name: string; language_preference?: string; items: MenuItem[] };
type CartLine = { uid: string; item: MenuItem; variant: Variant | null; modifiers: Modifier[]; qty: number; notes: string };
type SavedLine = { item_id: string; variant_id: string | null; modifier_ids: string[]; qty: number; notes: string };
type Quote = { subtotal: string; service_charge: string; tax_total: string; tax_inclusive: boolean; tax_label?: string; tax_rate?: string; rounding: string; total: string };
type Ticket = {
  id: string;
  code: string;
  status: "open" | "completed" | "voided" | "refunded";
  order_type: string;
  table_label: string | null;
  guest_name: string | null;
  note: string | null;
  placed_at: string;
  lines: { name: string; modifiers: string[]; quantity: string; unit_price: string; line_total: string; notes: string | null; mine: boolean; sent: boolean }[];
  subtotal: string;
  service_charge: string;
  tax_total: string;
  rounding: string;
  total: string;
  is_estimate: boolean;
  kitchen_state: "new" | "preparing" | "ready" | "done" | null;
  access_key: string | null;
  revised: boolean;
  order_no: string | null;
  batch_no: number;
  stage: "waiting" | "sent" | "pay" | "paid" | "cancelled";
  can_add: boolean;
};
type OrderType = "dine_in" | "takeaway";

const lineKey = (l: CartLine) => identityKey(l.item.id, l.variant?.id ?? null, l.modifiers.map((m) => m.id), l.notes);
const linePrice = (l: CartLine) => Number(l.variant?.sell_price ?? l.item.sell_price) + l.modifiers.reduce((s, m) => s + Number(m.price_delta), 0);
const lineSelection = (l: CartLine): Selection => {
  const chosen: Record<string, string[]> = {};
  for (const g of l.item.modifier_groups) {
    const ids = l.modifiers.filter((m) => g.modifiers.some((x) => x.id === m.id)).map((m) => m.id);
    if (ids.length) chosen[g.id] = ids;
  }
  return { variantId: l.variant?.id ?? null, chosen, qty: l.qty, notes: l.notes };
};
let lineSeq = 0;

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
  const suffix = token.slice(-16);
  const ORDER_KEY = `wp_menu_order:${suffix}`;
  const CART_KEY = `wp_menu_cart:${suffix}`;

  const [menu, setMenu] = useState<Menu | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [search, setSearch] = useState("");
  const [picker, setPicker] = useState<{ item: MenuItem; editUid: string | null; initial: Selection } | null>(null);
  const [checkout, setCheckout] = useState(false);
  const [orderType, setOrderType] = useState<OrderType>("dine_in");
  const [table, setTable] = useState("");
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [placed, setPlaced] = useState<{ id: string; key: string | null } | null>(null);
  // Adding another round to the table's open bill (bill-2): the menu again,
  // but the checkout adds to that bill instead of starting a new order.
  const [adding, setAdding] = useState<{ table: string | null; orderNo: string | null } | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const submitRef = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const chipRowRef = useRef<HTMLDivElement>(null);

  const loadMenu = useCallback(async () => {
    try {
      const m = await api<Menu>(`/menu/${token}`);
      syncLang(m.language_preference);
      const en = normalizeLang(m.language_preference) === "en";
      document.title = en ? `${m.business_name} Menu` : `Menu ${m.business_name}`;
      setMenu(m);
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
    }
  }, [token, syncLang]);
  useEffect(() => {
    void loadMenu();
    setPlaced(recall<{ id: string; key: string | null }>(ORDER_KEY));
  }, [loadMenu, ORDER_KEY]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12);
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
      if (!item || !item.available || (s.variant_id && !variant) || mods.length !== s.modifier_ids.length) {
        dropped.push(item?.name ?? t("Satu menu", "An item"));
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
    const saved = recall<{ lines: SavedLine[]; ref: string | null }>(CART_KEY);
    if (!saved) return;
    const { kept, dropped } = rebuild(saved.lines, menu);
    setCart(kept);
    submitRef.current = saved.ref;
    if (dropped.length)
      setNotice(
        t(
          `${dropped.join(", ")} sedang tidak tersedia dan dihapus dari pesananmu.`,
          `${dropped.join(", ")} is currently unavailable and was removed from your order.`
        )
      );
  }, [menu, CART_KEY, rebuild, t]);
  useEffect(() => {
    if (!restored.current) return;
    store(
      CART_KEY,
      cart.length
        ? { lines: cart.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((m) => m.id), qty: l.qty, notes: l.notes })), ref: submitRef.current }
        : null
    );
  }, [cart, CART_KEY]);

  function putLine(item: MenuItem, sel: Selection, replaceUid: string | null) {
    submitRef.current = null; // a changed cart is a new submission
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
  }

  function changeQty(uid: string, delta: number) {
    submitRef.current = null;
    setCart((prev) => prev.map((l) => (l.uid === uid ? { ...l, qty: Math.min(99, l.qty + delta) } : l)).filter((l) => l.qty > 0));
  }

  const body = useMemo(
    () => cart.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((m) => m.id), quantity: l.qty, notes: l.notes || null })),
    [cart]
  );

  // The real total, from the server, before sending.
  useEffect(() => {
    if (!checkout || cart.length === 0) {
      setQuote(null);
      return;
    }
    let cancelled = false;
    setQuoteError(null);
    const handle = setTimeout(() => {
      api<Quote>(`/menu/${token}/quote`, { body: { lines: body, order_type: adding ? "dine_in" : orderType } })
        .then((q) => !cancelled && setQuote(q))
        .catch(async (e: unknown) => {
          if (cancelled) return;
          setQuote(null);
          setQuoteError(e instanceof ApiError ? e.detail : t("Total belum bisa dihitung — periksa sinyal.", "Could not calculate total — check your signal."));
          if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
            const m = await loadMenu();
            if (m) {
              const { kept, dropped } = rebuild(
                cart.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((x) => x.id), qty: l.qty, notes: l.notes })),
                m
              );
              if (dropped.length) {
                setCart(kept);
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
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [checkout, body, orderType, token, loadMenu, rebuild, cart, adding, t]);

  const needsTable = !adding && orderType === "dine_in" && !table.trim();
  async function send() {
    if (cart.length === 0 || busy || !quote) return;
    if (!adding && orderType === "dine_in" && !table.trim()) {
      setSubmitError(t("Isi nomor meja dulu ya.", "Please enter your table number first."));
      return;
    }
    setBusy(true);
    setSubmitError(null);
    // One reference per submission, kept across retries and refreshes: if the
    // first try reached the café before the signal dropped, the retry returns
    // that same order instead of a second one.
    if (!submitRef.current) submitRef.current = newRef();
    store(CART_KEY, { lines: cart.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((m) => m.id), qty: l.qty, notes: l.notes })), ref: submitRef.current });
    try {
      const tk =
        adding && placed?.key
          ? await api<Ticket>(`/menu/${token}/orders/${placed.id}/lines`, {
              body: { key: placed.key, lines: body, note: note.trim() || null, client_ref: submitRef.current, expected_total: quote.total },
            })
          : await api<Ticket>(`/menu/${token}/orders`, {
              body: {
                lines: body,
                order_type: orderType,
                table_label: orderType === "dine_in" ? table.trim() : null,
                guest_name: name.trim() || null,
                note: note.trim() || null,
                client_ref: submitRef.current,
                expected_total: quote.total,
              },
            });
      const saved = adding && placed ? placed : { id: tk.id, key: tk.access_key };
      setAdding(null);
      store(ORDER_KEY, saved);
      store(CART_KEY, null);
      submitRef.current = null;
      setCart([]);
      setCheckout(false);
      setPlaced(saved);
    } catch (e: unknown) {
      if (e instanceof ApiError) {
        setSubmitError(e.detail);
        if (e.status === 409 && adding && /dibayar|dibatalkan|paid|cancelled/i.test(e.detail)) {
          // The table paid (or the bill was cancelled) meanwhile: this round
          // becomes a new order. The cart stays; the guest sends it again.
          setAdding(null);
          store(ORDER_KEY, null);
          setPlaced(null);
          submitRef.current = null;
        } else if (e.status === 409) {
          // A price or availability moved: re-quote with the cart intact.
          submitRef.current = null;
          setQuote(null);
          const m = await loadMenu();
          if (m) {
            const { kept, dropped } = rebuild(
              cart.map((l) => ({ item_id: l.item.id, variant_id: l.variant?.id ?? null, modifier_ids: l.modifiers.map((x) => x.id), qty: l.qty, notes: l.notes })),
              m
            );
            setCart(kept);
            if (dropped.length)
              setNotice(
                t(
                  `${dropped.join(", ")} sedang tidak tersedia dan dihapus dari pesananmu.`,
                  `${dropped.join(", ")} is currently unavailable and was removed from your order.`
                )
              );
          }
        }
      } else {
        setSubmitError(
          t(
            "Sinyal terputus. Tekan Kirim lagi — pesananmu tidak akan terkirim dua kali.",
            "Signal lost. Tap Send again — your order will not be submitted twice."
          )
        );
      }
    } finally {
      setBusy(false);
    }
  }

  function orderAgain() {
    store(ORDER_KEY, null);
    setPlaced(null);
    setAdding(null);
  }

  const q = search.trim().toLocaleLowerCase(locale);
  const items = useMemo(
    () => (menu?.items ?? []).filter((i) => !q || i.name.toLocaleLowerCase(locale).includes(q)),
    [menu, q, locale]
  );
  // till-10: read by section like a printed menu; a search shows one flat list.
  const grouped = useMemo(() => groupByCategory(items, lang), [items, lang]);
  const sections: { name: string | null; items: MenuItem[] }[] = useMemo(() => {
    const raw = q || grouped.length < 2 ? [{ name: null, items }] : grouped;
    // Keep available items first within each section; sold-out items stay visible below.
    return raw.map((sec) => ({
      name: sec.name,
      items: [...sec.items].sort((a, b) => Number(b.available) - Number(a.available)),
    }));
  }, [q, grouped, items]);
  const spyEntries = useMemo(
    () => sections.filter((s): s is { name: string; items: MenuItem[] } => s.name !== null).map((s) => ({ id: `menu-${s.name}`, label: s.name })),
    [sections]
  );
  const { current: activeSection, go: goSection } = useSectionSpy(spyEntries);

  useEffect(() => {
    const row = chipRowRef.current;
    if (!row || !activeSection) return;
    const chip = Array.from(row.querySelectorAll<HTMLElement>("[data-section-id]")).find((el) => el.dataset.sectionId === activeSection);
    if (!chip) return;
    const left = chip.offsetLeft - row.clientWidth / 2 + chip.clientWidth / 2;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollTo({ left: Math.max(0, left), behavior: calm ? "auto" : "smooth" });
  }, [activeSection]);

  if (placed && !adding) {
    return (
      <OrderStatus
        token={token}
        placed={placed}
        businessName={menu?.business_name ?? ""}
        onAgain={orderAgain}
        onAdd={(tableLabel, orderNo) => {
          submitRef.current = null;
          setSubmitError(null);
          setAdding({ table: tableLabel, orderNo: orderNo ?? null });
        }}
      />
    );
  }

  if (loadError && !menu) {
    return (
      <main className="mx-auto flex min-h-[100dvh] max-w-md items-center justify-center px-6 text-center">
        <div>
          <p className="text-lg font-semibold">{t("Menu belum bisa dibuka", "Menu unavailable")}</p>
          <p className="ink-soft mt-1 text-sm">{loadError}</p>
          <button onClick={() => void loadMenu()} className="btn-accent mt-5 px-6 py-3">
            {t("Coba lagi", "Try again")}
          </button>
        </div>
      </main>
    );
  }

  function lineBrief(l: CartLine): string {
    const parts: string[] = [];
    if (l.variant && l.item.variants.length > 1) parts.push(l.variant.name);
    if (l.modifiers.length > 0) parts.push(l.modifiers.map((m) => m.name).join(", "));
    if (l.notes) parts.push(l.notes);
    return parts.length ? `${l.qty}× ${parts.join(" · ")}` : "";
  }
  const count = cart.reduce((n, l) => n + l.qty, 0);
  const estimate = cart.reduce((s, l) => s + linePrice(l) * l.qty, 0);

  return (
    <main className="mx-auto min-h-[100dvh] max-w-lg px-4 pb-32">
      <header className="pb-2.5 pt-6">
        <h1 className="flex min-h-[34px] items-center" aria-label={menu?.business_name ?? undefined}>
          {menu ? (
            <BrandMark
              name={menu.business_name}
              size="md"
              className={
                menu.business_name.trim().toLowerCase() === "poernama"
                  ? "!w-[154px] text-[color:var(--ink)]"
                  : "max-w-full text-[26px] text-[color:var(--ink)]"
              }
            />
          ) : (
            <span className="sr-only"> </span>
          )}
        </h1>
        <p className="ink-soft mt-1 text-[13px] font-medium">
          {adding
            ? `${t("Menambah ke pesanan", "Adding to order")}${adding.orderNo ? ` ${adding.orderNo}` : ""}${adding.table ? ` · ${adding.table}` : ""}`
            : t("Pesan dari meja · bayar di kasir", "Order from your table · pay at the counter")}
        </p>
      </header>
      <div className="menu-sticky-bar sticky top-0 z-10 -mx-4 px-4 pb-2 pt-2" data-scrolled={scrolled ? "true" : "false"}>
        {adding && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-full bg-[color:var(--fill)] py-1 pl-1.5 pr-3.5">
            <button
              type="button"
              onClick={() => setAdding(null)}
              className="menu-press inline-flex min-h-[2.75rem] -my-1 items-center gap-1 rounded-full px-2.5 text-[13px] font-semibold text-[color:var(--ink)] hover:bg-[color:var(--row-hover)]"
            >
              <IconChevronLeft className="h-4 w-4 shrink-0" />
              {t("Lihat pesananku", "View my order")}
            </button>
            <span className="ink-soft truncate text-[12px] font-medium tabular-nums">
              {adding.orderNo ? `#${adding.orderNo}` : ""}
              {adding.orderNo && adding.table ? " · " : ""}
              {adding.table ?? ""}
            </span>
          </div>
        )}
        <div className="relative">
          <label className="block">
            <span className="sr-only">{t("Cari menu", "Search menu")}</span>
            <IconSearch className="ink-faint pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2" />
            <input
              ref={searchRef}
              type="search"
              enterKeyHint="search"
              autoComplete="off"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="field menu-search-input py-2.5 pl-10 pr-11"
              placeholder={t("Cari menu", "Search menu")}
            />
          </label>
          {search && (
            <button
              type="button"
              onClick={() => {
                setSearch("");
                searchRef.current?.focus();
              }}
              aria-label={t("Hapus pencarian", "Clear search")}
              className="icon-btn absolute right-0.5 top-1/2 h-10 w-10 -translate-y-1/2 rounded-full"
            >
              <IconClose className="h-4 w-4" />
            </button>
          )}
        </div>
        {sections.length > 1 && (
          <nav className="mt-2" aria-label={t("Kategori menu", "Menu categories")}>
            <div ref={chipRowRef} className="chip-row has-slide menu-chip-track">
              <SlideIndicator className="menu-chip-pill" watch={`${activeSection}:${lang}`} />
              {sections.map((sec) => {
                const sid = `menu-${sec.name}`;
                const active = sid === (activeSection || `menu-${sections[0].name}`);
                const availCount = sec.items.filter((i) => i.available).length;
                return (
                  <button
                    key={sec.name}
                    type="button"
                    data-section-id={sid}
                    data-slide-active={active}
                    aria-current={active ? "location" : undefined}
                    onClick={() => goSection(sid)}
                    className="menu-chip"
                  >
                    <span>{sec.name}</span>
                    <span className="menu-chip-count ink-faint text-[12px] font-normal tabular-nums">{availCount}</span>
                  </button>
                );
              })}
            </div>
          </nav>
        )}
      </div>

      {notice && (
        <div role="status" className="notice notice-warn mt-3 flex items-center justify-between gap-2 py-2.5 pl-4 pr-2">
          <p className="min-w-0 flex-1 text-[13.5px] leading-snug">{notice}</p>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label={t("Tutup pemberitahuan", "Dismiss notice")}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[color:var(--row-hover)] active:bg-[color:var(--row-press)]"
          >
            <IconClose className="h-4 w-4" />
          </button>
        </div>
      )}

      {menu === null ? (
        <ul className="mt-3 space-y-2" aria-busy>
          {Array.from({ length: 6 }).map((_, i) => (
            <li key={i} className="glass-card h-[4.5rem] animate-pulse" />
          ))}
        </ul>
      ) : items.length === 0 ? (
        <p className="ink-soft mt-10 text-center text-sm">
          {q
            ? t(`Tidak ada menu "${search}".`, `No items matching "${search}".`)
            : t("Menu belum diisi. Tanya kasir ya.", "No menu items yet. Please ask at the counter.")}
        </p>
      ) : (
        <>
          {q && (
            <p className="ink-faint mt-3 px-0.5 text-[12px] font-medium tabular-nums">
              {items.length} {isEn ? (items.length === 1 ? "result" : "results") : "menu ditemukan"}
            </p>
          )}
          {sections.map((sec, si) => (
            <section
              key={sec.name ?? "*"}
              id={sec.name ? `menu-${sec.name}` : undefined}
              className={`pane-in focus:outline-none ${adding ? "scroll-mt-44" : "scroll-mt-36"}`}
              style={{ ["--i" as string]: si }}
            >
              {sec.name && (
                <h2
                  className={`mb-2.5 flex items-center gap-3 text-[12px] font-semibold uppercase tracking-[0.1em] text-[color:var(--ink-soft)] ${
                    si === 0 ? "mt-3" : "mt-7"
                  }`}
                >
                  <span>{sec.name}</span>
                  <span className="h-px flex-1 bg-[color:var(--border)]" aria-hidden />
                </h2>
              )}
              <ul className={`glass-card overflow-hidden p-0 ${sec.name ? "" : q ? "mt-2" : "mt-3"}`}>
                {sec.items.map((item, i) => {
                  const itemLines = cart.filter((l) => l.item.id === item.id);
                  const inCart = itemLines.reduce((n, l) => n + l.qty, 0);
                  const quick = isQuickAdd(item);
                  const inlineStepper = quick && item.available && itemLines.length === 1;
                  const singleLine = inlineStepper ? itemLines[0] : null;
                  const sized = item.variants.length > 1;
                  const from = sized ? Math.min(...item.variants.map((v) => Number(v.sell_price))) : Number(item.sell_price);
                  const summaries = itemLines.map(lineBrief).filter(Boolean);
                  const summaryText =
                    summaries.length === 1
                      ? summaries[0]
                      : summaries.length > 1
                        ? `${summaries[0]} · +${summaries.length - 1} ${t("lagi", "more")}`
                        : null;

                  const textBlock = (
                    <div className={`min-w-0 flex-1 ${item.available ? "" : "opacity-65"}`}>
                      <p
                        className={`text-[16px] font-semibold leading-snug tracking-[-0.01em] ${
                          item.available ? "" : "line-through decoration-[color:var(--hairline-strong)]"
                        }`}
                      >
                        {item.name}
                      </p>
                      <p className="mt-1 flex flex-wrap items-baseline gap-x-1 text-[14px] leading-snug tabular-nums">
                        {sized && <span className="ink-soft font-normal">{t("dari", "from")}</span>}
                        <span className="font-medium text-[color:var(--ink)]">{formatRupiah(from)}</span>
                        {!quick && item.available && (
                          <span className="ink-faint font-normal">
                            · {sized ? t("pilih ukuran", "choose size") : t("pilih varian", "options")}
                          </span>
                        )}
                      </p>
                      {summaryText && item.available && (
                        <p className="mt-1.5 flex items-center gap-1.5 text-[12.5px] font-medium text-[color:var(--ink-soft)]">
                          <IconCheck className="h-3.5 w-3.5 shrink-0 text-[color:var(--good)]" />
                          <span className="truncate">{summaryText}</span>
                        </p>
                      )}
                    </div>
                  );

                  if (singleLine) {
                    return (
                      <li key={item.id} className={`flex min-h-[4.5rem] items-center gap-3 pr-3 ${i > 0 ? "hairline-t" : ""}`}>
                        <button
                          type="button"
                          onClick={() => setPicker({ item, editUid: singleLine.uid, initial: lineSelection(singleLine) })}
                          className="min-w-0 flex-1 py-3.5 pl-4 pr-1 text-left transition-colors hover:bg-[color:var(--row-hover)] active:bg-[color:var(--row-press)]"
                        >
                          {textBlock}
                        </button>
                        <div
                          role="group"
                          aria-label={t(`Jumlah ${item.name}`, `${item.name} quantity`)}
                          className="menu-stepper-in flex h-11 shrink-0 items-center rounded-full bg-[color:var(--surface-inset)] p-0.5"
                          style={{ boxShadow: "inset 0 0 0 1px var(--border)" }}
                        >
                          <button
                            type="button"
                            onClick={() => changeQty(singleLine.uid, -1)}
                            aria-label={
                              singleLine.qty === 1
                                ? t(`Kurangi ${item.name} (hapus)`, `Decrease ${item.name} (remove)`)
                                : t(`Kurangi ${item.name}`, `Decrease ${item.name}`)
                            }
                            className="menu-press flex h-10 w-10 items-center justify-center rounded-full text-[color:var(--ink)] hover:bg-[color:var(--surface)]"
                          >
                            {singleLine.qty === 1 ? (
                              <IconTrash className="h-4 w-4 text-[color:var(--ink-soft)]" />
                            ) : (
                              <IconMinus className="h-4 w-4" />
                            )}
                          </button>
                          <span className="min-w-[1.5rem] text-center text-[14px] font-semibold tabular-nums text-[color:var(--ink)]">
                            {singleLine.qty}
                          </span>
                          <button
                            type="button"
                            onClick={() => changeQty(singleLine.uid, 1)}
                            disabled={singleLine.qty >= 99}
                            aria-label={t(`Tambah ${item.name}`, `Increase ${item.name}`)}
                            className="menu-press flex h-10 w-10 items-center justify-center rounded-full bg-[color:var(--accent-fill)] text-[color:var(--on-accent)] disabled:opacity-35"
                          >
                            <IconPlus className="h-4 w-4" />
                          </button>
                        </div>
                      </li>
                    );
                  }

                  return (
                    <li key={item.id} className={i > 0 ? "hairline-t" : ""}>
                      <button
                        type="button"
                        disabled={!item.available}
                        onClick={() =>
                          quick
                            ? putLine(item, freshSelection(item), null)
                            : setPicker({ item, editUid: null, initial: freshSelection(item) })
                        }
                        className="flex min-h-[4.5rem] w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-[color:var(--row-hover)] active:bg-[color:var(--row-press)] disabled:cursor-not-allowed"
                      >
                        {textBlock}
                        {!item.available ? (
                          <span className="pill-quiet shrink-0">{t("Habis", "Sold out")}</span>
                        ) : inCart > 0 ? (
                          <span
                            key={inCart}
                            aria-hidden
                            className="badge-pop flex h-10 min-w-10 shrink-0 items-center justify-center rounded-full bg-[color:var(--accent-fill)] px-3 text-[14px] font-semibold tabular-nums text-[color:var(--on-accent)]"
                          >
                            {inCart}
                          </span>
                        ) : (
                          <span
                            aria-hidden
                            className="toggle-off flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[color:var(--ink)]"
                          >
                            <IconPlus className="h-[18px] w-[18px]" />
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </>
      )}

      {cart.length > 0 && !checkout && (
        <div className="bar-rise menu-bar-fade fixed inset-x-0 bottom-0 z-20 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-8">
          <button
            type="button"
            onClick={() => {
              setSubmitError(null);
              setCheckout(true);
            }}
            className="btn-accent menu-floating-cta menu-press mx-auto flex min-h-[3.5rem] w-full max-w-lg items-center justify-between gap-3 px-4 py-3 text-[15px]"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <span
                key={count}
                className="badge-pop flex h-7 min-w-7 shrink-0 items-center justify-center rounded-full bg-[color:var(--shell-ink)] px-2 text-[13px] font-semibold tabular-nums text-[color:var(--shell-bg)]"
              >
                {count}
              </span>
              <span className="truncate font-semibold">{t("Lihat pesanan", "View order")}</span>
              {adding?.table && (
                <span className="hidden truncate text-[12px] font-normal text-[color:var(--shell-ink-soft)] min-[360px]:inline">
                  · {adding.table}
                </span>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1 font-semibold tabular-nums">
              <Figure value={Number(estimate)} quick />
              <IconChevronRight className="h-4 w-4 text-[color:var(--shell-ink-soft)]" />
            </span>
          </button>
        </div>
      )}

      {picker && (
        <ProductPicker
          key={`${picker.item.id}:${picker.editUid ?? "new"}`}
          product={picker.item}
          initial={picker.initial}
          editing={picker.editUid !== null}
          onSubmit={(sel) => {
            putLine(picker.item, sel, picker.editUid);
            setPicker(null);
          }}
          onRemove={() => {
            if (picker.editUid) changeQty(picker.editUid, -999);
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}

      {checkout && (
        <div className="sheet-scrim z-50" onClick={() => !busy && setCheckout(false)}>
          <div role="dialog" aria-modal="true" aria-label={t("Pesanan kamu", "Your order")} className="sheet-panel sm:max-w-lg" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 pb-2 pt-4">
              <h2 className="text-[21px] font-semibold tracking-[-0.02em]">{t("Pesanan kamu", "Your order")}</h2>
              <button onClick={() => setCheckout(false)} aria-label={t("Kembali ke menu", "Back to menu")} className="icon-btn ink-soft -mr-2 h-10 w-10 rounded-full">
                <IconClose className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-5">
              {cart.length === 0 ? (
                <p className="ink-soft py-8 text-center text-sm">{t("Pesananmu kosong. Kembali ke menu untuk memilih.", "Your order is empty. Go back to the menu to pick items.")}</p>
              ) : (
                <ul className="hairline-t">
                  {cart.map((l) => (
                    <li key={l.uid} className="hairline-b flex items-start gap-3 py-3">
                      <button onClick={() => setPicker({ item: l.item, editUid: l.uid, initial: lineSelection(l) })} className="min-w-0 flex-1 text-left">
                        <p className="text-[15px] font-semibold leading-snug">{displayName(l.item, l.variant)}</p>
                        {l.modifiers.length > 0 && <p className="ink-soft text-[13px]">{l.modifiers.map((m) => m.name).join(", ")}</p>}
                        {l.notes && (
                          <p className="flex items-center gap-1 text-[13px]" style={{ color: "var(--warn)" }}>
                            <IconNote className="h-3.5 w-3.5 shrink-0" /> {l.notes}
                          </p>
                        )}
                        <p className="ink-faint text-xs tabular-nums">{formatRupiah(linePrice(l))} · {t("ubah", "edit")}</p>
                      </button>
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        <p className="text-[15px] font-semibold tabular-nums">{formatRupiah(linePrice(l) * l.qty)}</p>
                        <div className="surface-inset flex items-center rounded-xl p-0.5">
                          <button onClick={() => changeQty(l.uid, -1)} aria-label={t(`Kurangi ${l.item.name}`, `Decrease ${l.item.name}`)} className="h-9 w-9 rounded-[10px] text-lg">
                            −
                          </button>
                          <span className="w-7 text-center text-sm font-semibold tabular-nums">{l.qty}</span>
                          <button onClick={() => changeQty(l.uid, 1)} aria-label={t(`Tambah ${l.item.name}`, `Increase ${l.item.name}`)} className="h-9 w-9 rounded-[10px] text-lg">
                            +
                          </button>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {adding ? (
                <p className="ink-soft mt-4 text-[13px]">
                  {isEn
                    ? `Adding to ${adding.table ? `${adding.table}'s` : "your table's"} order.`
                    : `Ditambahkan ke pesanan${adding.table ? ` ${adding.table}` : " mejamu"}.`}
                </p>
              ) : (
              <>
              <div className="segmented mt-4 grid w-full grid-cols-2 gap-[3px]" role="group" aria-label={t("Makan di mana", "Dining option")}>
                {(
                  [
                    ["dine_in", t("Makan di sini", "Dine-in")],
                    ["takeaway", t("Bawa pulang", "Takeaway")],
                  ] as [OrderType, string][]
                ).map(([kind, label]) => (
                  <button key={kind} onClick={() => setOrderType(kind)} aria-pressed={orderType === kind} className="segmented-item min-h-[2.75rem]">
                    {label}
                  </button>
                ))}
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {orderType === "dine_in" && (
                  <input value={table} onChange={(e) => setTable(e.target.value.slice(0, 20))} className="field" placeholder={t("Nomor meja", "Table number")} aria-required="true" aria-label={t("Nomor meja", "Table number")} />
                )}
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value.slice(0, 60))}
                  className={`field ${orderType === "dine_in" ? "" : "col-span-2"}`}
                  placeholder={t("Nama (opsional)", "Name (optional)")}
                  aria-label={t("Nama", "Name")}
                />
              </div>
              </>
              )}
              <input value={note} onChange={(e) => setNote(e.target.value.slice(0, 200))} className="field mt-2" placeholder={t("Pesan untuk dapur (opsional)", "Note for kitchen (optional)")} aria-label={t("Pesan untuk dapur", "Note for kitchen")} />
            </div>

            <div className="hairline-t px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-3">
              {quote && (
                <dl className="mb-1 space-y-0.5 text-[13px]">
                  {(Number(quote.service_charge) > 0 || Number(quote.tax_total) > 0 || Number(quote.rounding) !== 0) && (
                    <div className="flex justify-between">
                      <dt className="ink-soft">Subtotal</dt>
                      <dd className="tabular-nums">{formatRupiah(quote.subtotal)}</dd>
                    </div>
                  )}
                  {Number(quote.service_charge) > 0 && (
                    <div className="flex justify-between">
                      <dt className="ink-soft">Service</dt>
                      <dd className="tabular-nums">{formatRupiah(quote.service_charge)}</dd>
                    </div>
                  )}
                  {Number(quote.tax_total) > 0 && (
                    <div className="flex justify-between">
                      <dt className="ink-soft">{taxLineLabel(quote.tax_label, quote.tax_rate, quote.tax_inclusive, lang)}</dt>
                      <dd className="tabular-nums">{formatRupiah(quote.tax_total)}</dd>
                    </div>
                  )}
                  {Number(quote.rounding) !== 0 && (
                    <div className="flex justify-between">
                      <dt className="ink-soft">{t("Pembulatan", "Rounding")}</dt>
                      <dd className="tabular-nums">{formatRupiah(quote.rounding)}</dd>
                    </div>
                  )}
                </dl>
              )}
              <div className="flex items-baseline justify-between">
                <span className="ink-soft text-sm">Total</span>
                <span className={`text-[26px] font-semibold tabular-nums tracking-[-0.02em] ${quote ? "" : "opacity-50"}`}>{formatRupiah(quote?.total ?? estimate)}</span>
              </div>
              <p className="ink-soft mt-1 text-[13px] leading-snug">
                {adding || orderType === "dine_in"
                  ? t(
                      "Belum dibayar. Kasir mengonfirmasi pesananmu lalu mengirimnya ke dapur/bar, dan notanya diantar ke meja. Bayar di kasir sebelum pulang.",
                      "Unpaid. Staff confirm your order, send it to the bar/kitchen, and bring a table bill. Pay at the counter before leaving."
                    )
                  : t(
                      "Belum dibayar. Setelah kirim, sebutkan nomor pesanan di kasir dan bayar di sana. Pesanan dibuat setelah dibayar.",
                      "Unpaid. After sending, give your order number and pay at the counter. Preparation starts once paid."
                    )}
              </p>
              {(quoteError || submitError) && (
                <p role="alert" className="notice notice-bad mt-2">
                  {submitError ?? quoteError}
                </p>
              )}
              <button onClick={send} disabled={busy || cart.length === 0 || !quote || needsTable} className="btn-accent mt-3 w-full py-3.5 text-base">
                {busy
                  ? t("Mengirim…", "Sending…")
                  : !quote && !quoteError
                    ? t("Menghitung total…", "Calculating total…")
                    : adding
                      ? t("Tambahkan ke pesanan", "Add to order")
                      : t("Kirim pesanan", "Submit order")}
              </button>
              <FormHint
                missing={
                  cart.length === 0
                    ? t("Pilih menu dulu", "Pick items first")
                    : needsTable
                      ? t("Isi nomor meja dulu ya", "Please enter your table number")
                      : null
                }
              />
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

// Only what is known (bill-2): the cashier has or has not sent the items, and
// the bill is or is not paid. No kitchen progress is claimed from a printer.
const DINE_IN_STEPS_ID = ["Menunggu kasir", "Dikirim ke dapur/bar", "Lunas"];
const DINE_IN_STEPS_EN = ["Waiting for cashier", "Sent to bar/kitchen", "Paid"];
const TAKEAWAY_STEPS_ID = ["Bayar di kasir", "Lunas · dibuat"];
const TAKEAWAY_STEPS_EN = ["Pay at counter", "Paid · preparing"];

function OrderStatus({
  token,
  placed,
  businessName,
  onAgain,
  onAdd,
}: {
  token: string;
  placed: { id: string; key: string | null };
  businessName: string;
  onAgain: () => void;
  onAdd: (table: string | null, orderNo?: string | null) => void;
}) {
  const { isEn, t } = useLang();
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);

  const load = useCallback(async () => {
    try {
      const tk = await api<Ticket>(`/menu/${token}/orders/${placed.id}${placed.key ? `?key=${encodeURIComponent(placed.key)}` : ""}`);
      setTicket(tk);
      setError(null);
    } catch (e: unknown) {
      if (e instanceof ApiError && e.status === 404) setGone(true);
      else
        setError(
          t(
            "Status belum bisa diperbarui — periksa sinyal. Nomor pesananmu tetap berlaku.",
            "Could not refresh status — check your signal. Your order number is still valid."
          )
        );
    }
  }, [token, placed, t]);

  const finished = ticket !== null && (ticket.stage === "paid" || ticket.stage === "cancelled");
  useEffect(() => {
    void load();
    if (finished) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 6000);
    return () => clearInterval(id);
  }, [load, finished]);

  if (gone) {
    return (
      <main className="mx-auto flex min-h-[100dvh] max-w-md flex-col items-center justify-center px-6 text-center">
        <p className="text-lg font-semibold">{t("Pesanan tidak ditemukan", "Order not found")}</p>
        <p className="ink-soft mt-1 text-sm">{t("Tanyakan ke kasir, atau buat pesanan baru.", "Ask at the counter, or place a new order.")}</p>
        <button onClick={onAgain} className="btn-accent mt-5 px-6 py-3">
          {t("Kembali ke menu", "Back to menu")}
        </button>
      </main>
    );
  }

  const stage = ticket?.stage;
  const dineIn = ticket?.order_type === "dine_in" && stage !== "pay";
  const steps = dineIn ? (isEn ? DINE_IN_STEPS_EN : DINE_IN_STEPS_ID) : isEn ? TAKEAWAY_STEPS_EN : TAKEAWAY_STEPS_ID;
  const stepIndex = !ticket ? -1 : dineIn ? (stage === "waiting" ? 0 : stage === "sent" ? 1 : 2) : stage === "pay" ? 0 : 1;
  const cancelled = stage === "cancelled";
  const paid = stage === "paid";

  const headline = !ticket
    ? t("Memuat pesanan…", "Loading order…")
    : cancelled
      ? ticket.status === "refunded"
        ? t("Pesanan dikembalikan", "Order refunded")
        : t("Pesanan dibatalkan", "Order cancelled")
      : stage === "waiting"
        ? t("Menunggu konfirmasi kasir", "Waiting for cashier confirmation")
        : stage === "sent"
          ? t("Pesanan dikirim ke dapur/bar", "Sent to bar/kitchen")
          : stage === "pay"
            ? t("Sebutkan nomor ini di kasir", "Give this number at the counter")
            : ticket.order_type === "takeaway"
              ? t("Sudah dibayar · sedang dibuat", "Paid · being prepared")
              : t("Lunas · terima kasih!", "Paid · thank you!");

  const sub = !ticket
    ? ""
    : cancelled
      ? t("Kasir tidak memproses pesanan ini. Silakan tanya di kasir.", "This order was not processed. Please check with the counter.")
      : stage === "waiting"
        ? t(
            "Kasir memeriksa pesananmu lalu mengirimnya ke dapur/bar. Nota akan diantar ke mejamu.",
            "Staff are reviewing your order before sending it to the bar/kitchen. Your table bill will be brought over."
          )
        : stage === "sent"
          ? t(
              "Nota diantar ke mejamu sebagai tanda pesanan diterima. Bayar di kasir sebelum pulang.",
              "A table bill confirms your order is in progress. Pay at the counter before leaving."
            )
          : stage === "pay"
            ? t("Bayar di kasir dulu ya. Pesanan dibuat setelah dibayar.", "Please pay at the counter. Preparation begins once paid.")
            : ticket.order_type === "takeaway"
              ? t("Sebutkan nomor pesananmu saat mengambil.", "Give your order number when collecting.")
              : t("Sampai jumpa lagi!", "See you again soon!");

  const others = ticket ? ticket.lines.some((l) => !l.mine) && ticket.lines.some((l) => l.mine) : false;

  return (
    <main className="mx-auto min-h-[100dvh] max-w-md px-4 pb-10 pt-6">
      <p className="ink-soft text-[13px] font-medium">{businessName}</p>
      <section className="glass-card mt-3 px-6 pb-6 pt-7 text-center" aria-live="polite">
        <p className="ink-soft text-sm">{t("Nomor pesanan", "Order number")}</p>
        <p className="mt-1 text-[64px] font-semibold leading-none tabular-nums tracking-[-0.03em]">{ticket ? ticket.order_no ?? ticket.code : "…"}</p>
        {ticket?.order_type === "dine_in" && ticket.table_label && <p className="mt-1 text-[17px] font-semibold">{ticket.table_label}</p>}
        <h1 className="mt-4 text-[20px] font-semibold tracking-[-0.015em]">{headline}</h1>
        <p className="ink-soft mx-auto mt-1 max-w-[19rem] text-[15px]">{sub}</p>
        {ticket?.revised && !cancelled && !paid && (
          <p className="notice notice-warn mt-3 text-sm">
            {t("Kasir memperbarui pesananmu. Periksa isi dan totalnya di bawah.", "Staff updated your order. Please review the items and total below.")}
          </p>
        )}
        {error && <p className="notice notice-warn mt-3 text-sm">{error}</p>}

        {ticket && !cancelled && (
          <ol className="mt-6 grid gap-1.5 text-left" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }} aria-label={t("Langkah pesanan", "Order progress")}>
            {steps.map((label, i) => {
              const done = i < stepIndex || (paid && i === stepIndex);
              const current = !done && i === stepIndex;
              return (
                <li key={label} aria-current={current ? "step" : undefined}>
                  <span className="block h-1.5 rounded-full" style={{ background: done ? "var(--good)" : current ? "var(--ink)" : "var(--fill)" }} />
                  <span className={`mt-1.5 flex items-center gap-1 text-[12px] leading-tight ${current ? "font-semibold" : done ? "ink-soft" : "ink-faint"}`}>
                    {done && <IconCheck className="h-3 w-3 shrink-0" />}
                    {label}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {ticket && ticket.can_add && dineIn && !paid && !cancelled && (
        <button onClick={() => onAdd(ticket.table_label, ticket.order_no ?? ticket.code)} className="btn-accent mt-3 w-full py-3.5 text-base">
          {t("Tambah pesanan", "Add more items")}
        </button>
      )}

      {ticket && (
        <section className="glass-card mt-3 overflow-hidden p-0" aria-label={t("Isi pesanan", "Order items")}>
          <ul>
            {ticket.lines.map((l, i) => (
              <li key={i} className={`flex items-start justify-between gap-3 px-5 py-3 ${i > 0 ? "hairline-t" : ""}`}>
                <div className="min-w-0">
                  <p className="text-[15px] font-semibold">
                    {Number(l.quantity)}× {l.name}
                    {others && l.mine && <span className="ink-soft text-[13px] font-normal">{t(" · kamu", " · yours")}</span>}
                  </p>
                  {l.modifiers.length > 0 && <p className="ink-soft text-[13px]">{l.modifiers.join(", ")}</p>}
                  {l.notes && <p className="ink-soft text-[13px]">{t("Catatan:", "Note:")} {l.notes}</p>}
                  {dineIn && ticket.status === "open" && (
                    <p className={`mt-0.5 text-[12px] font-medium ${l.sent ? "ink-soft" : ""}`} style={l.sent ? undefined : { color: "var(--warn)" }}>
                      {l.sent ? t("Dikirim ke dapur/bar", "Sent to bar/kitchen") : t("Menunggu kasir", "Waiting for cashier")}
                    </p>
                  )}
                </div>
                <span className="shrink-0 text-sm tabular-nums">{formatRupiah(l.line_total)}</span>
              </li>
            ))}
          </ul>
          <div className="hairline-t flex items-baseline justify-between px-5 py-3">
            <span className="ink-soft text-sm">
              {!ticket.is_estimate
                ? t("Total dibayar", "Total paid")
                : dineIn
                  ? t("Total meja sementara", "Estimated table bill")
                  : t("Total dibayar di kasir", "Total due at counter")}
            </span>
            <span className="text-[21px] font-semibold tabular-nums">{formatRupiah(ticket.total)}</span>
          </div>
          {(ticket.table_label || ticket.guest_name) && (
            <p className="ink-soft hairline-t px-5 py-2.5 text-[13px]">
              {ticket.order_type === "takeaway" ? t("Bawa pulang", "Takeaway") : ticket.table_label}
              {ticket.guest_name ? ` · ${ticket.guest_name}` : ""}
            </p>
          )}
        </section>
      )}

      {finished && (
        <button onClick={onAgain} className="btn-accent mt-5 w-full py-3.5 text-base">
          {t("Pesan lagi", "Order again")}
        </button>
      )}
    </main>
  );
}
