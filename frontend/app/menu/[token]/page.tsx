"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { formatRupiah } from "@/lib/format";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { Figure, MoonSpinner, SlideIndicator } from "@/components/motion";
import { Skeleton } from "@/components/ui";
import { useSectionSpy } from "@/components/SectionIndex";
import { IconCheck, IconChevronLeft, IconChevronRight, IconClose, IconPlus, IconSearch } from "@/components/icons";
import { IconMinus, IconTrash } from "./menuIcons";
import { MenuCartSheet } from "./MenuCartSheet";
import { MenuItemSheet } from "./MenuItemSheet";
import { OrderStatusView } from "./OrderStatusView";
import {
  MenuBrand,
  lineKey,
  linePrice,
  lineSelection,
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
import { groupByCategory, newRef } from "@/lib/pos";

// The QR menu (M11-T1, svc-8, bill-2): the customer's side of the same system.
// A guest scans the code on the table, chooses, sees the real total, and sends.
// Nothing is charged here. Dine-in: the order joins the table's open bill, the
// cashier confirms it and sends it to the Bar/Dapur, staff bring the nota to the
// table, and the table pays at the counter before leaving; the guest can add
// another round from here. Takeaway: pay at the counter, then it is made. The
// page says only what is known: waiting for the cashier, sent, paid. The order
// is kept by the server; the phone keeps only its id and its private key.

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
  const [retryingLoad, setRetryingLoad] = useState(false);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [search, setSearch] = useState("");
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
  const [placed, setPlaced] = useState<{ id: string; key: string | null } | null>(null);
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
  const submitRef = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const chipRowRef = useRef<HTMLDivElement>(null);

  const loadMenu = useCallback(async (manual = false) => {
    if (manual) setRetryingLoad(true);
    try {
      const m = await api<Menu>(`/menu/${token}`);
      syncLang(m.language_preference);
      const en = normalizeLang(m.language_preference) === "en";
      document.title = en ? `${m.business_name} Menu` : `Menu ${m.business_name}`;
      setMenu(m);
      setLoadError(null);
      return m;
    } catch (e: unknown) {
      if (e instanceof ApiError) {
        setLoadError({ kind: "api", message: e.detail });
      } else {
        setLoadError({
          kind: "network",
          message:
            getActiveLang() === "en"
              ? "Check your phone signal and try reloading, or order directly at the counter."
              : "Periksa sinyal HP kamu lalu coba lagi, atau pesan langsung ke kasir.",
        });
      }
      return null;
    } finally {
      if (manual) setRetryingLoad(false);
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
    if (!replaceUid) setJustAdded({ n: Date.now(), text: `+${sel.qty} ${displayName(item, selectedVariant(item, sel))}` });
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
  }, [checkout, body, orderType, token, loadMenu, rebuild, cart, adding, t, quoteTick]);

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
      setNote("");
      setCheckout(false);
      setPlaced(saved);
      window.scrollTo(0, 0);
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
    window.scrollTo(0, 0);
  }

  const q = search.trim().toLocaleLowerCase(locale);
  const items = useMemo(
    () => (menu?.items ?? []).filter((i) => !q || i.name.toLocaleLowerCase(locale).includes(q)),
    [menu, q, locale]
  );
  const allCategories = useMemo(
    () => groupByCategory(menu?.items ?? [], lang).map((g) => g.name),
    [menu, lang]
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
  const menuVisible = !(placed && !adding);
  const spyEntries = useMemo(
    () =>
      menuVisible
        ? sections
            .filter((s): s is { name: string; items: MenuItem[] } => s.name !== null)
            .map((s) => ({ id: `menu-${s.name}`, label: s.name }))
        : [],
    [menuVisible, sections]
  );
  const { current: activeSection, go: goSection } = useSectionSpy(spyEntries);

  useEffect(() => {
    const row = chipRowRef.current;
    if (!row || !activeSection) return;
    const chip = Array.from(row.querySelectorAll<HTMLElement>("[data-section-id]")).find((el) => el.dataset.sectionId === activeSection);
    if (!chip) return;
    const maxScroll = Math.max(0, row.scrollWidth - row.clientWidth);
    if (maxScroll <= 1) return;
    const pad = 20;
    const chipLeft = chip.offsetLeft;
    const chipRight = chipLeft + chip.offsetWidth;
    if (chipLeft >= row.scrollLeft + pad && chipRight <= row.scrollLeft + row.clientWidth - pad) return;
    const target = Math.min(maxScroll, Math.max(0, chipLeft - row.clientWidth / 2 + chip.offsetWidth / 2));
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    row.scrollTo({ left: target, behavior: calm ? "auto" : "smooth" });
  }, [activeSection]);

  if (placed && !adding) {
    return (
      <OrderStatusView
        token={token}
        placed={placed}
        businessName={menu?.business_name ?? ""}
        onAgain={orderAgain}
        onAdd={(tableLabel, orderNo) => {
          submitRef.current = null;
          setSubmitError(null);
          setAdding({ table: tableLabel, orderNo: orderNo ?? null });
          window.scrollTo(0, 0);
        }}
      />
    );
  }

  if (loadError && !menu) {
    const isNet = loadError.kind === "network";
    return (
      <main className="mx-auto flex min-h-[100dvh] max-w-md items-center justify-center px-6 py-10">
        <div className="w-full max-w-sm">
          <h1 className="text-[19px] font-semibold tracking-[-0.015em] text-[color:var(--ink)]">
            {t("Menu belum bisa dibuka", "Menu unavailable")}
          </h1>
          <p className="ink-soft mt-1.5 text-[14.5px] leading-relaxed">{loadError}</p>
          <button
            type="button"
            disabled={retryingLoad}
            onClick={() => void loadMenu(true)}
            className="btn-accent menu-press mt-5 min-h-[3rem] px-6 text-[15px]"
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
      <header className="pb-2 pt-5">
        <h1 className="flex min-h-[34px] items-center" aria-label={menu?.business_name ?? undefined}>
          {menu ? (
            <MenuBrand name={menu.business_name} />
          ) : (
            <Skeleton className="h-7 w-36 rounded-full" />
          )}
        </h1>
        <p className="ink-soft mt-1 text-[13px] font-medium">
          {adding
            ? t("Pesan tambahan · masuk ke tagihan meja", "Add-on round · joins your table bill")
            : t("Pesan dari meja · bayar di kasir", "Order from your table · pay at the counter")}
        </p>
      </header>
      <div
        className="menu-sticky-bar sticky top-0 z-10 -mx-4 px-4 pb-2 pt-2"
        data-scrolled={scrolled ? "true" : "false"}
        data-sheet-open={checkout && cart.length > 0 ? "true" : "false"}
      >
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
            <span className="ink-soft truncate text-[12px] font-medium">
              {adding.orderNo ? <span className="tabular-nums">#{adding.orderNo}</span> : ""}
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
              className="icon-btn absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 rounded-full"
            >
              <IconClose className="h-4 w-4" />
            </button>
          )}
        </div>
        {menu === null ? (
          <div className="mt-2.5 flex gap-2 overflow-hidden py-1" aria-hidden>
            <Skeleton className="h-9 w-20 shrink-0 rounded-full" />
            <Skeleton className="h-9 w-24 shrink-0 rounded-full" />
            <Skeleton className="h-9 w-24 shrink-0 rounded-full" />
            <Skeleton className="h-9 w-20 shrink-0 rounded-full" />
          </div>
        ) : sections.length > 1 && (
          <nav className="menu-chip-nav mt-2" aria-label={t("Kategori menu", "Menu categories")}>
            <div ref={chipRowRef} className="chip-row has-slide menu-chip-track">
              <SlideIndicator
                key={adding ? "add" : "main"}
                className="menu-chip-pill"
                watch={`${activeSection}:${lang}:${adding ? "a" : "m"}`}
              />
              {sections.map((sec) => {
                const sid = `menu-${sec.name}`;
                const active = sid === (activeSection || `menu-${sections[0].name}`);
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
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[color:var(--row-hover)] active:bg-[color:var(--row-press)]"
          >
            <IconClose className="h-4 w-4" />
          </button>
        </div>
      )}

      {menu === null ? (
        <div className="mt-2.5" aria-busy="true" aria-label={t("Memuat menu", "Loading menu")}>
          <Skeleton className="mb-2 h-3.5 w-16 rounded-full" />
          <ul className="glass-card overflow-hidden p-0">
            {Array.from({ length: 5 }).map((_, i) => (
              <li key={i} className={`flex min-h-[3.875rem] items-center gap-3 px-4 py-2.5 ${i > 0 ? "hairline-t" : ""}`}>
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className={`h-4 rounded-full ${i % 2 === 0 ? "w-40" : "w-28"}`} />
                  <Skeleton className={`h-3.5 rounded-full ${i % 2 === 0 ? "w-28" : "w-20"}`} />
                </div>
                <Skeleton className="h-11 w-11 shrink-0 rounded-full" />
              </li>
            ))}
          </ul>
          <Skeleton className="mb-2 mt-5 h-3.5 w-20 rounded-full" />
          <ul className="glass-card overflow-hidden p-0">
            {Array.from({ length: 2 }).map((_, i) => (
              <li key={i} className={`flex min-h-[3.875rem] items-center gap-3 px-4 py-2.5 ${i > 0 ? "hairline-t" : ""}`}>
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-4 w-32 rounded-full" />
                  <Skeleton className="h-3.5 w-24 rounded-full" />
                </div>
                <Skeleton className="h-11 w-11 shrink-0 rounded-full" />
              </li>
            ))}
          </ul>
        </div>
      ) : items.length === 0 ? (
        <div className="mt-8 px-1">
          {q ? (
            <>
              <p className="text-[17px] font-semibold tracking-[-0.015em] text-[color:var(--ink)]">
                {t(`Tidak ada "${search.trim()}"`, `No matches for "${search.trim()}"`)}
              </p>
              <p className="ink-soft mt-1 text-[14px] leading-relaxed">
                {t(
                  "Coba kata lain, atau langsung pilih kategori di bawah.",
                  "Try another keyword, or jump to a category below."
                )}
              </p>
              <div className="mt-4">
                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    searchRef.current?.focus();
                  }}
                  className="btn-accent menu-press min-h-[2.75rem] px-5 text-[14px]"
                >
                  {t("Hapus pencarian", "Clear search")}
                </button>
              </div>
              {allCategories.length > 1 && (
                <div className="mt-4 flex flex-wrap gap-2">
                  {allCategories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => {
                        setSearch("");
                        requestAnimationFrame(() =>
                          requestAnimationFrame(() => goSection(`menu-${cat}`))
                        );
                      }}
                      className="choice-chip menu-press min-h-[2.75rem] px-4 text-[14px]"
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <p className="text-[17px] font-semibold tracking-[-0.015em] text-[color:var(--ink)]">
                {t("Menu belum tersedia", "No menu items yet")}
              </p>
              <p className="ink-soft mt-1 text-[14px] leading-relaxed">
                {t("Silakan tanya kasir untuk daftar menu hari ini.", "Please ask at the counter for today's menu.")}
              </p>
            </>
          )}
        </div>
      ) : (
        <>
          {q && (
            <p className="ink-faint mt-3 px-0.5 text-[12px] font-medium">
              <span className="tabular-nums">{items.length}</span>{" "}
              {isEn ? (items.length === 1 ? "result" : "results") : "menu ditemukan"}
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
                  className={`mb-2 flex items-center gap-3 text-[12px] font-semibold uppercase tracking-[0.1em] text-[color:var(--ink-soft)] ${
                    si === 0 ? "mt-2.5" : "mt-5"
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
                      <p className="mt-0.5 flex flex-wrap items-baseline gap-x-1 text-[14px] leading-snug">
                        {sized && <span className="ink-soft font-normal">{t("dari", "from")}</span>}
                        <span className="font-medium tabular-nums text-[color:var(--ink)]">{formatRupiah(from)}</span>
                        {!quick && item.available && (
                          <span className="ink-faint font-normal">
                            · {sized ? t("pilih ukuran", "choose size") : t("pilih varian", "options")}
                          </span>
                        )}
                      </p>
                      {summaryText && item.available && (
                        <p className="mt-1 flex items-center gap-1.5 text-[12.5px] font-medium text-[color:var(--ink-soft)]">
                          <IconCheck className="h-3.5 w-3.5 shrink-0 text-[color:var(--ink)]" />
                          <span className="truncate">{summaryText}</span>
                        </p>
                      )}
                    </div>
                  );

                  if (singleLine) {
                    return (
                      <li
                        key={item.id}
                        className={`flex min-h-[3.875rem] items-center gap-2 pr-2.5 transition-colors hover:bg-[color:var(--row-hover)] ${i > 0 ? "hairline-t" : ""}`}
                      >
                        <button
                          type="button"
                          onClick={() => openPicker(item, singleLine.uid, lineSelection(singleLine))}
                          className="min-w-0 flex-1 py-2.5 pl-4 pr-1 text-left"
                        >
                          {textBlock}
                        </button>
                        <div
                          role="group"
                          aria-label={t(`Jumlah ${item.name}`, `${item.name} quantity`)}
                          className="menu-stepper-in flex h-11 shrink-0 items-center overflow-hidden rounded-full bg-[color:var(--surface-inset)] ring-1 ring-inset ring-[color:var(--border)]"
                        >
                          <button
                            type="button"
                            onClick={() => changeQty(singleLine.uid, -1)}
                            aria-label={
                              singleLine.qty === 1
                                ? t(`Kurangi ${item.name} (hapus)`, `Decrease ${item.name} (remove)`)
                                : t(`Kurangi ${item.name}`, `Decrease ${item.name}`)
                            }
                            className="menu-stepper-btn menu-press flex h-11 w-11 items-center justify-center rounded-full text-[color:var(--ink)]"
                          >
                            <span
                              aria-hidden
                              className="menu-stepper-disc flex h-9 w-9 items-center justify-center rounded-full"
                            >
                              {singleLine.qty === 1 ? (
                                <IconTrash className="h-4 w-4 text-[color:var(--ink-soft)]" />
                              ) : (
                                <IconMinus className="h-4 w-4" />
                              )}
                            </span>
                          </button>
                          <span className="min-w-[1.5rem] text-center text-[14px] font-semibold tabular-nums text-[color:var(--ink)]">
                            {singleLine.qty}
                          </span>
                          <button
                            type="button"
                            onClick={() => changeQty(singleLine.uid, 1)}
                            disabled={singleLine.qty >= 99}
                            aria-label={t(`Tambah ${item.name}`, `Increase ${item.name}`)}
                            className="menu-press flex h-11 w-11 items-center justify-center rounded-full disabled:opacity-35"
                          >
                            <span
                              aria-hidden
                              className="flex h-9 w-9 items-center justify-center rounded-full bg-[color:var(--accent-fill)] text-[color:var(--on-accent)]"
                            >
                              <IconPlus className="h-4 w-4" />
                            </span>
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
                            : openPicker(item, null, freshSelection(item))
                        }
                        className="flex min-h-[3.875rem] w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[color:var(--row-hover)] active:bg-[color:var(--row-press)] disabled:cursor-not-allowed"
                      >
                        {textBlock}
                        {!item.available ? (
                          <span className="pill-quiet shrink-0">{t("Habis", "Sold out")}</span>
                        ) : inCart > 0 ? (
                          <span
                            key={inCart}
                            aria-hidden
                            className="badge-pop flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-[color:var(--accent-fill)] px-3 text-[14px] font-semibold tabular-nums text-[color:var(--on-accent)]"
                          >
                            {inCart}
                          </span>
                        ) : (
                          <span
                            aria-hidden
                            className="toggle-off flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[color:var(--ink)]"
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
            aria-label={t(
              `Lihat pesanan, ${count} item, ${formatRupiah(estimate)}`,
              `View order, ${count} ${count === 1 ? "item" : "items"}, ${formatRupiah(estimate)}`
            )}
            className="btn-accent menu-floating-cta menu-press mx-auto flex min-h-[3.5rem] w-full max-w-lg items-center justify-between gap-3 px-4 py-2 text-[15px]"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <span
                key={count}
                className="badge-pop flex h-7 min-w-7 shrink-0 items-center justify-center rounded-full bg-[color:var(--shell-ink)] px-2 text-[13px] font-semibold tabular-nums text-[color:var(--shell-bg)]"
              >
                {count}
              </span>
              <span className="min-w-0 text-left">
                <span className="block truncate font-semibold leading-tight">
                  {t("Lihat pesanan", "View order")}
                </span>
                {justAdded ? (
                  <span
                    key={justAdded.n}
                    className="menu-added-in mt-0.5 flex items-center gap-1 text-[12.5px] font-normal leading-tight text-[color:var(--shell-ink-soft)]"
                  >
                    <IconCheck className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{justAdded.text}</span>
                  </span>
                ) : adding?.table ? (
                  <span className="mt-0.5 block truncate text-[12px] font-normal leading-tight text-[color:var(--shell-ink-soft)]">
                    {adding.table}
                  </span>
                ) : null}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1 font-semibold tabular-nums">
              <Figure value={Number(estimate)} quick />
              <IconChevronRight className="h-4 w-4 text-[color:var(--shell-ink-soft)]" />
            </span>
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
          initial={lastPicker.current.initial}
          editing={lastPicker.current.editUid !== null}
          onSubmit={(sel) => {
            if (picker) putLine(picker.item, sel, picker.editUid);
            setPicker(null);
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
        busy={busy}
        onClose={() => !busy && setCheckout(false)}
        onEditLine={(l) => openPicker(l.item, l.uid, lineSelection(l))}
        onChangeQty={changeQty}
        onOrderType={setOrderType}
        onTable={setTable}
        onName={setName}
        onNote={setNote}
        onRetryQuote={() => setQuoteTick((n) => n + 1)}
        onSubmit={() => void send()}
      />
    </main>
  );
}
