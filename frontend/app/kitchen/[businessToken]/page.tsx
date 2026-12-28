"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { api, ApiError, sayFailure, type Seen } from "@/lib/api";
import { useStayAwake, useTryAgain } from "@/lib/hooks";
import type { PosBusiness, StaffLite } from "@/components/pos/StaffDoor";
import { KitchenBootError, KitchenLoading, KitchenPinPad, KitchenStaffPicker } from "./KitchenDoor";
import { IconAlert, IconChevronRight, IconLock, IconPlugOff } from "@/components/icons";
import { SlideIndicator } from "@/components/motion";
import { SETTLE_MS, useSteadyTaps } from "@/components/taps";
import { BrandMark } from "@/components/ui";
import { setCafeClock } from "@/lib/cafe-clock";
import { formatQty } from "@/lib/format";
import { normalizeLang, useLang } from "@/lib/i18n";
import { clockTime, orderLabel, type KitchenBoard, type KitchenLine, type KitchenTicket, type PrepState } from "@/lib/pos";
import { AllDayRail, allDayKey, byOldest } from "./AllDayRail";
import { CancelBanners } from "./CancelBanners";
import { KitchenHistory } from "./KitchenHistory";
import { IconRefresh, IconVolumeOff, IconVolumeOn } from "./KitchenIcons";
import { playCancelChime, playNewOrderChime, soundBlocked, unlockAudio } from "./sound";
import { TicketCard, kitchenHeading, type CodedTicket } from "./TicketCard";
import styles from "./kitchen.module.css";

// Kitchen display (M11-T2, svc-4/7). Same pairing link as the till, a
// different page. Paid orders and what tables have sent, oldest first, in the
// order the work happens: Baru -> Disiapkan -> Siap diambil -> Diserahkan. Every move sends
// the state this screen was showing, so two screens cannot skip a step for
// each other. Polled every few seconds; a kitchen's wifi is not to be trusted
// with a socket, and a failed refresh keeps the last board on screen.

const KITCHEN_TOKEN_KEY = "wp_kitchen_token";
const KITCHEN_SOUND_KEY = "wp_kitchen_sound";
const HISTORY_LIMIT = 30;
/** A tapped ticket leaves its place only once the hand has been still this long:
 *  a quick second tap still lands on it, and the next ticket is still where the
 *  cook saw it. */
const STILL_MS = 500;

export default function KitchenPage() {
  const { isEn, syncLang, t } = useLang();
  const params = useParams<{ businessToken: string }>();
  const pairingToken = params.businessToken;
  const [business, setBusiness] = useState<PosBusiness | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  // The server could not be reached when this opened: asked again by itself.
  const [bootWait, setBootWait] = useState(false);
  // Why the board is gone, when nobody locked it.
  const [ended, setEnded] = useState<string | undefined>(undefined);
  const [booting, setBooting] = useState(false);
  const [staff, setStaff] = useState<StaffLite | null>(null);
  const [pin, setPin] = useState("");
  const [shake, setShake] = useState(false);
  const [loginNotice, setLoginNotice] = useState<string | undefined>(undefined);
  const loginNoticeSticky = useRef(false);
  const loginNoticeTimer = useRef<number | undefined>(undefined);
  const shakeTimer = useRef<number | undefined>(undefined);
  const loginInFlight = useRef(false);
  const [token, setToken] = useState<string | null>(null);
  const [staffName, setStaffName] = useState("");

  function clearLoginNotice() {
    window.clearTimeout(loginNoticeTimer.current);
    loginNoticeSticky.current = false;
    setLoginNotice(undefined);
  }

  function showLoginNotice(message: string, autoClearMs?: number) {
    window.clearTimeout(loginNoticeTimer.current);
    loginNoticeSticky.current = !autoClearMs;
    setLoginNotice(message);
    if (autoClearMs) {
      loginNoticeTimer.current = window.setTimeout(() => {
        loginNoticeSticky.current = false;
        setLoginNotice((cur) => (cur === message ? undefined : cur));
      }, autoClearMs);
    }
  }

  useEffect(() => {
    try {
      const saved = localStorage.getItem(KITCHEN_TOKEN_KEY);
      if (saved) {
        const [, payload] = saved.split(".");
        const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
        if (claims.exp * 1000 > Date.now()) {
          setToken(saved);
          setStaffName(localStorage.getItem(`${KITCHEN_TOKEN_KEY}:name`) ?? "");
        }
      }
    } catch {
      /* no saved session */
    }
    boot();
    return () => {
      window.clearTimeout(loginNoticeTimer.current);
      window.clearTimeout(shakeTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairingToken, syncLang]);
  function boot() {
    api<PosBusiness>(`/pos/business/${pairingToken}`)
      .then((b) => {
        setBootError(null);
        setBootWait(false);
        syncLang(b.language_preference);
        setCafeClock(b);
        const en = normalizeLang(b.language_preference) === "en";
        document.title = en ? `${b.business_name} Kitchen` : `Dapur ${b.business_name}`;
        setBusiness(b);
      })
      .catch((e: unknown) => {
        setBootWait(!(e instanceof ApiError && e.decided));
        setBootError(sayFailure(e, t("Tidak bisa terhubung ke server.", "Could not connect to the server.")));
      });
  }
  useTryAgain(bootWait, boot);

  async function login(who: StaffLite, entered: string) {
    if (loginInFlight.current) return;
    loginInFlight.current = true;
    try {
      const res = await api<{ token: string; staff_name: string; business_name: string }>("/pos/login", {
        body: { pairing_token: pairingToken, staff_id: who.id, pin: entered },
      });
      localStorage.setItem(KITCHEN_TOKEN_KEY, res.token);
      localStorage.setItem(`${KITCHEN_TOKEN_KEY}:name`, res.staff_name);
      setToken(res.token);
      setStaffName(res.staff_name);
      setPin("");
      clearLoginNotice();
    } catch (e: unknown) {
      if (e instanceof ApiError && e.status === 401 && /^(Perangkat ini|This device)/i.test(e.detail)) {
        // Re-paired while open: no PIN will work here again (as on the till).
        setBootError(e.detail);
        return;
      }
      if (!(e instanceof ApiError)) {
        showLoginNotice(t("Tidak bisa terhubung ke server — periksa Wi-Fi, lalu coba lagi.", "Could not connect to the server — check Wi-Fi and try again."));
      } else if (e.status === 401) {
        const detail = e.detail.trim();
        if (!detail || /^(unauthorized|pin salah|incorrect pin)/i.test(detail)) {
          showLoginNotice(t("PIN salah, coba lagi.", "Wrong PIN, try again."), 4500);
        } else {
          showLoginNotice(detail);
        }
      } else {
        showLoginNotice(e.detail || t("Tidak bisa masuk — coba lagi.", "Could not sign in — try again."));
      }
      setPin("");
      setShake(true);
      window.clearTimeout(shakeTimer.current);
      shakeTimer.current = window.setTimeout(() => setShake(false), 500);
    } finally {
      loginInFlight.current = false;
    }
  }

  function lock() {
    localStorage.removeItem(KITCHEN_TOKEN_KEY);
    localStorage.removeItem(`${KITCHEN_TOKEN_KEY}:name`);
    setToken(null);
    setStaff(null);
    setPin("");
  }

  if (bootError) {
    return (
      <KitchenBootError
        detail={bootError}
        onRetry={() => window.location.reload()}
      />
    );
  }

  if (token) {
    return <Board token={token} businessName={business?.business_name ?? ""} staffName={staffName} onLock={lock} onExpired={(why) => { lock(); setEnded(why); }} />;
  }

  if (!business) {
    return <KitchenLoading />;
  }

  // The same door as the till: who is on, then their PIN on the pad.
  if (!staff) {
    return (
      <KitchenStaffPicker
        business={business}
        note={ended}
        onPick={(s) => {
          setEnded(undefined);
          setStaff(s);
          setPin("");
          clearLoginNotice();
        }}
      />
    );
  }

  return (
    <KitchenPinPad
      businessName={business.business_name}
      staff={staff}
      pin={pin}
      shake={shake}
      notice={loginNotice}
      onBack={() => {
        setStaff(null);
        setPin("");
        clearLoginNotice();
      }}
      onDigit={(d) => {
        if (pin.length >= 4 || loginInFlight.current) return;
        if (!loginNoticeSticky.current) clearLoginNotice();
        const next = pin + d;
        setPin(next);
        if (next.length === 4) void login(staff, next);
      }}
      onDelete={() => setPin((p) => p.slice(0, -1))}
    />
  );
}

function Board({
  token,
  businessName,
  staffName,
  onLock,
  onExpired,
}: {
  token: string;
  businessName: string;
  staffName: string;
  onLock: () => void;
  onExpired: (why: string) => void;
}) {
  const { lang, syncLang, t } = useLang();
  const [board, setBoard] = useState<KitchenBoard | null>(null);
  const [tab, setTab] = useState<"queue" | "history">("queue");
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  // Shown above the columns only if the refreshed board removes the affected
  // ticket (e.g. another tablet handed it over); otherwise the inline card notice suffices.
  const [banner, setBanner] = useState<{ orderId: string; message: string } | null>(null);
  const bannerTimer = useRef<number | undefined>(undefined);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const lastOk = useRef<number | null>(null);
  const [offset, setOffset] = useState(0); // server clock − this tablet's clock
  const [, setTick] = useState(0);
  const [mounted, setMounted] = useState(false);
  const [soundOn, setSoundOn] = useState(true);
  const soundOnRef = useRef(true);
  const [focusItemKey, setFocusItemKey] = useState<string | null>(null);
  const [recentNewCount, setRecentNewCount] = useState(0);
  const recentNewTimer = useRef<number | undefined>(undefined);
  const [freshIds, setFreshIds] = useState<Record<string, boolean>>({});
  const seenTicketIds = useRef<Set<string> | null>(null);
  const seenCancelIds = useRef<Set<string> | null>(null);
  const inFlight = useRef(false);
  /** Boards in a row that did not come. One lost question must not hide new orders for 30 s; a slow line gets more time. */
  const missed = useRef(0);
  // kasir-5: taps on their way, and a count that moves with each one's start and
  // end. A board asked for before that count moved does not know about the tap.
  const taps = useRef({ open: 0, count: 0 });
  useStayAwake(true);
  // kasir-6: and after it moved, the spot that was tapped takes no taps for a moment.
  useSteadyTaps();
  const lastPress = useRef(-Infinity);
  // Sound on, but the browser is still holding it back: the button says so.
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    const look = () => setQuiet(soundBlocked());
    look();
    const id = window.setInterval(look, 5000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    const pressed = () => {
      lastPress.current = performance.now();
      unlockAudio();
      window.setTimeout(() => setQuiet(soundBlocked()), 600);
    };
    window.addEventListener("pointerdown", pressed, true);
    return () => window.removeEventListener("pointerdown", pressed, true);
  }, []);
  async function handStill() {
    const giveUp = performance.now() + STILL_MS * 5; // somebody who never stops tapping
    for (;;) {
      const now = performance.now();
      const left = Math.min(lastPress.current + STILL_MS, giveUp) - now;
      if (left <= 0) return;
      await new Promise((r) => window.setTimeout(r, left));
    }
  }

  useEffect(() => {
    setMounted(true);
    try {
      const saved = localStorage.getItem(KITCHEN_SOUND_KEY);
      if (saved === "off") {
        setSoundOn(false);
        soundOnRef.current = false;
      }
    } catch {
      /* ignore storage errors */
    }
    return () => {
      window.clearTimeout(bannerTimer.current);
      window.clearTimeout(recentNewTimer.current);
    };
  }, []);

  function toggleSound() {
    unlockAudio();
    if (soundOn && quiet) {
      playNewOrderChime(); // the tap that lets it sound must not also mute it
      return;
    }
    setSoundOn((prev) => {
      const next = !prev;
      soundOnRef.current = next;
      try {
        localStorage.setItem(KITCHEN_SOUND_KEY, next ? "on" : "off");
      } catch {
        /* ignore */
      }
      if (next) playNewOrderChime();
      return next;
    });
  }

  function arrived(added: KitchenTicket[]) {
    setFreshIds((prev) => {
      const copy = { ...prev };
      for (const tk of added) copy[tk.order_id] = true;
      return copy;
    });
    const addedIds = added.map((tk) => tk.order_id);
    window.setTimeout(() => {
      setFreshIds((prev) => {
        const copy = { ...prev };
        for (const id of addedIds) delete copy[id];
        return copy;
      });
    }, 18000);
    setRecentNewCount((c) => c + added.length);
    window.clearTimeout(recentNewTimer.current);
    recentNewTimer.current = window.setTimeout(() => setRecentNewCount(0), 6000);
    if (soundOnRef.current) playNewOrderChime();
  }

  const boardSeen = useRef<Seen>(null);
  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    let outdated = false;
    try {
      const asked = taps.current.count;
      const before = boardSeen.current?.data as KitchenBoard | undefined;
      const data = await api<KitchenBoard>("/pos/kitchen/board", { token, seen: boardSeen, giveUpMs: Math.min(30_000, 8_000 * 2 ** missed.current) });
      missed.current = 0;
      if (before && data !== before) {
        // A ticket that says the same stays the same object: its card is not drawn again.
        const had = new Map(before.tickets.map((tk) => [JSON.stringify(tk), tk]));
        data.tickets = data.tickets.map((tk) => had.get(JSON.stringify(tk)) ?? tk);
      }
      if (taps.current.count !== asked || taps.current.open > 0) {
        // Shown, it would put the ticket back in the column it just left. Orders
        // this screen never had come on at once: a tick without an answer takes 30 s.
        outdated = true;
        const seen = seenTicketIds.current;
        const unseen = seen ? data.tickets.filter((tk) => !seen.has(tk.order_id)) : [];
        if (seen && unseen.length > 0) {
          unseen.forEach((tk) => seen.add(tk.order_id));
          setBoard((b) => b && { ...b, tickets: [...b.tickets, ...unseen] });
          arrived(unseen);
        }
        return;
      }
      syncLang(data.language_preference);

      // Detect newly arrived orders & cancellations after the first board load.
      const nextTicketIds = new Set(data.tickets.map((tk) => tk.order_id));
      const nextCancelIds = new Set(data.cancellations.map((tk) => tk.order_id));
      if (seenTicketIds.current !== null) {
        const added = data.tickets.filter((tk) => !seenTicketIds.current!.has(tk.order_id));
        if (added.length > 0) arrived(added);
      }
      if (seenCancelIds.current !== null) {
        const addedCancels = data.cancellations.filter((tk) => !seenCancelIds.current!.has(tk.order_id));
        if (addedCancels.length > 0 && soundOnRef.current) {
          playCancelChime();
        }
      }
      seenTicketIds.current = nextTicketIds;
      seenCancelIds.current = nextCancelIds;

      setCafeClock(data);
      setBoard(data);
      // An unchanged board still carries the time of the answer it came with.
      if (data !== before) setOffset(new Date(data.server_time).getTime() - Date.now());
      // An unchanged board draws nothing, unless this ends a silence the screen may be telling about.
      if (lastOk.current === null || Date.now() - lastOk.current > 15_000) setTick((n) => n + 1);
      lastOk.current = Date.now();
      setFetchError(null);
    } catch (e: unknown) {
      missed.current++;
      if (e instanceof ApiError && e.status === 401) return onExpired(e.detail);
      // Keep the last board on screen: a failed refresh must never look like an empty kitchen.
      setFetchError(sayFailure(e, t("Tidak bisa terhubung ke server", "Could not connect to the server")));
    } finally {
      inFlight.current = false;
      // A tap still on its way asks again itself when it is done.
      if (outdated && taps.current.open === 0) void loadRef.current();
    }
  }, [token, onExpired, syncLang, t]);
  const loadRef = useRef(load);
  loadRef.current = load;
  function tapStarts() {
    taps.current.open++;
    taps.current.count++;
  }
  function tapEnds() {
    taps.current.open--;
    taps.current.count++;
    if (taps.current.open === 0) void load();
  }

  useEffect(() => {
    void load();
    const poll = setInterval(() => void load(), 4000);
    const clock = setInterval(() => setTick((n) => n + 1), 15000);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [load]);

  // An ojol driver asks for the app's own code. It is on the paper slip but not
  // in the board's answer, so each ojol order is looked up once, on its receipt.
  const [ojolCodes, setOjolCodes] = useState<Record<string, string>>({});
  const askedCodes = useRef(new Set<string>());
  useEffect(() => {
    if (!board) return;
    for (const tk of [...board.tickets, ...board.cancellations, ...board.history]) {
      const id = tk.order_id;
      if (tk.order_type !== "pickup" || askedCodes.current.has(id)) continue;
      askedCodes.current.add(id);
      api<{ external_ref: string | null }>(`/pos/orders/${id}/receipt`, { token }).then(
        (r) => {
          const code = r.external_ref?.trim();
          if (code) setOjolCodes((c) => ({ ...c, [id]: code }));
        },
        () => askedCodes.current.delete(id) // asked again with the next refresh
      );
    }
  }, [board, token]);
  const withCode = (list: KitchenTicket[]): CodedTicket[] => list.map((tk) => (ojolCodes[tk.order_id] ? { ...tk, external_ref: ojolCodes[tk.order_id] } : tk));

  const now = Date.now() + offset;
  const staleSeconds = lastOk.current ? Math.floor((Date.now() - lastOk.current) / 1000) : null;
  const stale = fetchError !== null || (staleSeconds !== null && staleSeconds > 20);

  function notify(id: string, message: string | null) {
    setNotices((n) => {
      const next = { ...n };
      if (message) next[id] = message;
      else delete next[id];
      return next;
    });
    if (message)
      window.setTimeout(
        () =>
          setNotices((n) => {
            if (n[id] !== message) return n;
            const next = { ...n };
            delete next[id];
            return next;
          }),
        8000
      );
  }

  function announce(orderId: string, message: string) {
    setBanner({ orderId, message });
    window.clearTimeout(bannerTimer.current);
    bannerTimer.current = window.setTimeout(() => setBanner((cur) => (cur?.orderId === orderId && cur.message === message ? null : cur)), 8000);
  }

  function replaceTicket(updated: KitchenTicket) {
    setBanner((cur) => (cur?.orderId === updated.order_id ? null : cur));
    setBoard((b) => {
      if (!b) return b;
      const isDone = updated.state === "done";
      const tickets = isDone
        ? b.tickets.filter((tk) => tk.order_id !== updated.order_id)
        : b.tickets.map((tk) => (tk.order_id === updated.order_id ? updated : tk));
      const prevCancel = b.cancellations.find((tk) => tk.order_id === updated.order_id);
      const cancellations = b.cancellations.filter((tk) => tk.order_id !== updated.order_id);
      let history = b.history;
      if (isDone) {
        const entry: KitchenTicket = prevCancel
          ? {
              ...updated,
              reversal_reason: updated.reversal_reason ?? prevCancel.reversal_reason,
              reversed_by: updated.reversed_by ?? prevCancel.reversed_by,
              reversed_at: updated.reversed_at ?? prevCancel.reversed_at,
            }
          : updated;
        history = [entry, ...b.history.filter((tk) => tk.order_id !== updated.order_id)].slice(0, HISTORY_LIMIT);
      }
      return { ...b, tickets, cancellations, history };
    });
  }

  /** One tap, one move. The state the tablet was showing goes with it, so a
   *  second tablet that already moved the ticket wins and this one is told. */
  async function move(ticket: KitchenTicket, state: PrepState) {
    if (busy[ticket.order_id]) return;
    unlockAudio();
    setBusy((b) => ({ ...b, [ticket.order_id]: true }));
    notify(ticket.order_id, null);
    setBanner((cur) => (cur?.orderId === ticket.order_id ? null : cur));
    tapStarts();
    try {
      const updated = await api<KitchenTicket>(`/pos/kitchen/${ticket.order_id}/state`, {
        token,
        body: ticket.status === "completed" ? { state, expected: ticket.state } : { state },
      });
      await handStill();
      replaceTicket(updated);
    } catch (e: unknown) {
      await handStill();
      const message = sayFailure(e, t("Belum tersimpan — periksa koneksi, lalu coba lagi.", "Not saved — check connection and try again."));
      notify(ticket.order_id, message);
      announce(ticket.order_id, `${orderLabel(ticket, lang)}: ${message}`);
    } finally {
      tapEnds();
      setBusy((b) => ({ ...b, [ticket.order_id]: false }));
    }
  }

  /** Shown at once: a cook ticks three dishes in a row, faster than the server
   *  answers. They are saved one after the other, in the order they were tapped. */
  const [ticking, setTicking] = useState<Record<string, number>>({});
  const tickQueue = useRef<Record<string, Promise<void>>>({});
  const lastTick = useRef({ lineId: "", at: -Infinity });
  /** Of each dish with ticks on their way: how many, and what the server last said of it. */
  const told = useRef<Record<string, { open: number; done: boolean }>>({});
  function tick(orderId: string, lineId: string, done: boolean) {
    setBoard((b) => b && { ...b, tickets: b.tickets.map((tk) => (tk.order_id === orderId ? { ...tk, lines: tk.lines.map((l) => (l.line_id === lineId ? { ...l, done } : l)) } : tk)) });
  }

  function toggleLine(ticket: KitchenTicket, line: KitchenLine) {
    const id = ticket.order_id;
    const lineId = line.line_id;
    if (!lineId || busy[id] || ticket.state === "ready") return;
    const last = lastTick.current;
    if (last.lineId === lineId && performance.now() - last.at < SETTLE_MS) return; // the second half of a double tap
    lastTick.current = { lineId, at: performance.now() };
    const done = !line.done;
    const server = (told.current[lineId] ??= { open: 0, done: line.done });
    server.open++;
    unlockAudio();
    tick(id, lineId, done);
    setTicking((n) => ({ ...n, [id]: (n[id] ?? 0) + 1 }));
    notify(id, null);
    setBanner((cur) => (cur?.orderId === id ? null : cur));
    tapStarts();
    const save = async () => {
      try {
        const updated = await api<KitchenTicket>(`/pos/kitchen/${id}/lines/${lineId}`, { token, body: { done } });
        server.done = done;
        if (tickQueue.current[id] === mine) replaceTicket(updated); // an earlier answer does not know the later ticks
      } catch (e: unknown) {
        if (server.open === 1) tick(id, lineId, server.done); // a later tap on this dish is still to be saved
        const message = sayFailure(e, t("Belum tersimpan — coba lagi.", "Not saved — try again."));
        notify(id, message);
        announce(id, `${orderLabel(ticket, lang)}: ${message}`);
      } finally {
        if (--server.open === 0) delete told.current[lineId];
        tapEnds();
        setTicking((n) => ({ ...n, [id]: (n[id] ?? 1) - 1 }));
      }
    };
    const mine: Promise<void> = (tickQueue.current[id] ?? Promise.resolve()).then(save);
    tickQueue.current[id] = mine;
  }

  // The same two functions for every drawing, so that a card can tell nothing changed for it.
  const acts = useRef({ move, toggleLine });
  acts.current = { move, toggleLine };
  const onMove = useCallback((tk: KitchenTicket, state: PrepState) => void acts.current.move(tk, state), []);
  const onToggle = useCallback((tk: KitchenTicket, line: KitchenLine) => void acts.current.toggleLine(tk, line), []);

  const columns: { state: PrepState; title: string; hint: string; empty: string }[] = [
    { state: "new", title: t("Baru", "New"), hint: t("Belum dimulai", "Not started yet"), empty: t("Tidak ada pesanan baru", "No new orders") },
    { state: "preparing", title: t("Disiapkan", "Preparing"), hint: t("Centang item jika ada beberapa menu", "Tick items on multi-item orders"), empty: t("Belum ada yang dimasak", "Nothing preparing") },
    { state: "ready", title: t("Siap diambil", "Ready"), hint: t("Tunggu sampai diserahkan", "Waiting for handover"), empty: t("Belum ada yang siap", "Nothing ready") },
  ];
  const tickets = withCode(board?.tickets ?? []);
  const bannerTicketVisible =
    banner !== null &&
    (tickets.some((tk) => tk.order_id === banner.orderId) ||
      (board?.cancellations.some((tk) => tk.order_id === banner.orderId) ?? false));
  const showBanner = banner !== null && !bannerTicketVisible;
  const activeFocusKey =
    focusItemKey &&
    tickets.some(
      (tk) => tk.state !== "ready" && tk.lines.some((l) => !l.done && allDayKey(l) === focusItemKey)
    )
      ? focusItemKey
      : null;
  // While one dish is picked out, its tickets lead every lane. A ticket keeps
  // that place once its dish is ticked off, so nothing moves under the hand.
  const lanesRef = useRef<HTMLDivElement>(null);
  const picked = useRef<{ key: string | null; ids: Set<string> }>({ key: null, ids: new Set() });
  if (picked.current.key !== activeFocusKey) picked.current = { key: activeFocusKey, ids: new Set() };
  if (activeFocusKey) {
    for (const tk of tickets) {
      if (tk.state !== "ready" && tk.lines.some((l) => !l.done && allDayKey(l) === activeFocusKey)) picked.current.ids.add(tk.order_id);
    }
  }
  const pickedFirst = (list: KitchenTicket[]) => [
    ...list.filter((tk) => picked.current.ids.has(tk.order_id)),
    ...list.filter((tk) => !picked.current.ids.has(tk.order_id)),
  ];
  useEffect(() => {
    lanesRef.current?.querySelectorAll("[data-lane]").forEach((lane) => lane.scrollTo({ top: 0 }));
  }, [activeFocusKey]);
  const historyCount = board?.history.length ?? 0;
  const audible = soundOn && !quiet;
  const soundLabel = audible
    ? t("Suara aktif", "Chime on")
    : soundOn
      ? t("Ketuk untuk suara", "Tap for sound")
      : t("Suara mati", "Sound off");
  const isPoernama = !businessName || businessName.trim().toLowerCase() === "poernama";
  const wallClock = mounted ? clockTime(new Date(now).toISOString(), lang) : "";

  function portionCount(list: KitchenTicket[], includeDone: boolean): number {
    let sum = 0;
    for (const tk of list) {
      for (const l of tk.lines) {
        if (!includeDone && l.done) continue;
        const q = Number(l.quantity);
        if (Number.isFinite(q) && q > 0) sum += q;
      }
    }
    return Math.round(sum * 1000) / 1000;
  }

  return (
    <main className={styles.boardShell}>
      <header className={styles.shellBar}>
        <div className={`${styles.shellRow} mx-auto flex h-full max-w-[1720px] items-center gap-2.5 px-3 sm:px-4 xl:gap-5 xl:px-5`}>
          <div className="flex min-w-0 items-center gap-2 xl:gap-3">
            {businessName ? (
              <BrandMark
                name={businessName}
                showWordmark={isPoernama}
                size="sm"
                className={
                  isPoernama
                    ? "!w-[98px] shrink-0 text-[color:var(--shell-ink)] xl:!w-[122px]"
                    : "max-w-[9rem] shrink-0 !text-[1.0625rem] text-[color:var(--shell-ink)] xl:max-w-[12rem] xl:!text-[1.2rem]"
                }
              />
            ) : null}
            <span className={`${styles.shellDivider} max-md:hidden`} aria-hidden />
            <p className="min-w-0 max-w-[9.5rem] max-md:hidden truncate text-[14px] text-[color:var(--shell-ink-soft)] xl:max-w-[14rem] xl:text-[15px]">
              {t("Dapur", "Kitchen")} · <span className="font-semibold text-[color:var(--shell-ink)]">{staffName}</span>
            </p>
          </div>

          <div
            className={`${styles.shellSeg} has-slide shrink-0`}
            role="tablist"
            aria-label={t("Tampilan dapur", "Kitchen view")}
          >
            <SlideIndicator className={styles.shellSegThumb} watch={tab} />
            <button
              type="button"
              role="tab"
              aria-selected={tab === "queue"}
              data-slide-active={tab === "queue"}
              onClick={() => setTab("queue")}
              className={styles.shellSegBtn}
            >
              <span>{t("Antrean", "Queue")}</span>
              <span className={`${styles.shellSegCount} tabular-nums`}>{tickets.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "history"}
              data-slide-active={tab === "history"}
              onClick={() => setTab("history")}
              className={styles.shellSegBtn}
            >
              <span>{t("Sudah diserahkan", "Handed over")}</span>
              {board !== null ? (
                <span className={`${styles.shellSegCount} tabular-nums`}>{historyCount}</span>
              ) : null}
            </button>
          </div>

          <div className={`${styles.shellTools} ml-auto flex shrink-0 items-center gap-2 xl:gap-2.5`}>
            {recentNewCount > 0 && tab === "queue" ? (
              // Lanes run oldest first, so a new order lands at the bottom of New:
              // one tap brings it into view.
              <button
                type="button"
                className={`${styles.arrivalChip} tabular-nums`}
                aria-live="polite"
                aria-label={`+${recentNewCount} ${t("baru", "new")}`}
                onClick={() => {
                  const ids = Object.keys(freshIds);
                  const el = ids.length
                    ? document.querySelector(`[data-order="${ids[ids.length - 1]}"]`)
                    : null;
                  el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
                }}
              >
                +{recentNewCount} <span className="max-lg:hidden">{t("baru", "new")}</span>
                <IconChevronRight className="h-4 w-4 rotate-90" />
              </button>
            ) : null}
            {wallClock ? (
              <p
                className="hidden px-1 text-[17px] font-semibold tracking-[-0.01em] text-[color:var(--shell-ink)] tabular-nums sm:block xl:text-[18px]"
                aria-label={t("Jam dapur", "Kitchen clock")}
              >
                {wallClock}
              </p>
            ) : null}
            <button
              type="button"
              onClick={toggleSound}
              aria-pressed={audible}
              aria-label={audible ? t("Suara pesanan aktif — ketuk untuk bisukan", "Order chime on — tap to mute") : t("Suara mati — ketuk untuk aktifkan suara pesanan", "Sound off — tap to enable order chime")}
              title={audible ? soundLabel : t("Suara mati — ketuk untuk aktifkan", "Sound off — tap to enable")}
              className={`${styles.shellIconBtn} ${audible ? "" : styles.shellIconBtnMuted}`}
            >
              {audible ? (
                <IconVolumeOn className="h-[19px] w-[19px] shrink-0" />
              ) : (
                <>
                  <IconVolumeOff className="h-[18px] w-[18px] shrink-0" />
                  <span className="max-lg:hidden">{soundLabel}</span>
                </>
              )}
            </button>
            <p
              className={`${styles.statusPill} ${stale ? styles.statusPillStale : ""}`}
              role="status"
            >
              <span
                className={`${styles.statusDot} ${
                  board === null && !fetchError
                    ? styles.statusDotInit
                    : stale
                      ? styles.statusDotStale
                      : ""
                }`}
              />
              {board === null && !fetchError
                ? t("Menghubungkan…", "Connecting…")
                : stale
                  ? t("Terputus", "Offline")
                  : t("Tersambung", "Connected")}
            </p>
            <button
              type="button"
              onClick={onLock}
              className={styles.shellLockBtn}
              aria-label={t("Kunci layar dapur", "Lock kitchen screen")}
              title={t("Kunci layar dapur", "Lock kitchen screen")}
            >
              <IconLock className="h-[17px] w-[17px]" />
              <span className="max-lg:hidden">{t("Kunci", "Lock")}</span>
            </button>
          </div>
        </div>
      </header>

      {stale && board !== null ? (
        <div className={styles.offlineBar} role="alert">
          <div className="mx-auto flex max-w-[1720px] flex-wrap items-center gap-3 px-3 py-2.5 sm:px-4 xl:px-5">
            <span className={styles.offlineIconWell}>
              <IconPlugOff className="h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[15.5px] font-bold leading-snug tracking-[-0.01em] xl:text-[16.5px]">
                {t("Koneksi terputus — pesanan baru mungkin belum masuk", "Connection lost — new orders may not appear")}
              </p>
              <p className={`${styles.offlineSub} tabular-nums`}>
                {lastOk.current
                  ? t(
                      `Menampilkan data terakhir pukul ${clockTime(new Date(lastOk.current + offset).toISOString(), lang)} · mencoba lagi otomatis`,
                      `Showing last update at ${clockTime(new Date(lastOk.current + offset).toISOString(), lang)} · retrying automatically`
                    )
                  : t("Mencoba menyambung kembali otomatis", "Retrying connection automatically")}
              </p>
            </div>
            <button type="button" onClick={() => void load()} className={styles.offlineRetry}>
              <IconRefresh className="h-[18px] w-[18px]" />
              <span>{t("Coba lagi", "Retry")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {board !== null && tab === "queue" && tickets.length > 0 ? (
        <AllDayRail
          tickets={tickets}
          selectedKey={activeFocusKey}
          onSelect={setFocusItemKey}
        />
      ) : null}

      <div className="mx-auto flex min-h-0 w-full max-w-[1720px] flex-1 flex-col px-3 py-1.5 sm:px-4 xl:px-5 xl:py-2">
        {board === null ? (
          fetchError ? (
            <div className="flex flex-1 items-center justify-center py-8">
              <div className={styles.bootCard} role="alert">
                <span className="surface-inset ink-soft mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-[color:var(--border)]">
                  <IconPlugOff className="h-7 w-7" />
                </span>
                <h1 className="text-[1.375rem] font-semibold tracking-[-0.02em]">
                  {t("Antrean belum bisa dimuat", "Could not load queue")}
                </h1>
                <p className="ink-soft mt-2 text-base leading-relaxed">
                  {fetchError}. {t("Pesanan tidak hilang — layar akan mencoba lagi otomatis.", "Orders are safe — the display will retry automatically.")}
                </p>
                <button type="button" onClick={() => void load()} className="btn-accent mt-6 min-h-[3.25rem] !rounded-2xl px-6 text-base">
                  <IconRefresh className="h-5 w-5" />
                  <span>{t("Coba sekarang", "Try now")}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3 xl:gap-4" aria-busy="true" role="status">
              {[0, 1, 2].map((i) => (
                <div key={i} className={`${styles.lane} p-3`}>
                  <div className="skeleton mb-3 h-7 w-28" />
                  <div className="skeleton mb-3 h-48 w-full" />
                  <div className="skeleton h-36 w-full" />
                </div>
              ))}
            </div>
          )
        ) : tab === "history" ? (
          <div className="min-h-0 flex-1 overflow-y-auto pb-6">
            <KitchenHistory tickets={withCode(board.history)} now={now} onBackToQueue={() => setTab("queue")} />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {showBanner && banner ? (
              <div role="alert" className="notice notice-warn mb-3 flex shrink-0 items-center justify-between gap-3 text-[15.5px] font-semibold">
                <p className="flex min-w-0 items-center gap-2.5">
                  <IconAlert className="h-5 w-5 shrink-0" />
                  <span className="min-w-0">{banner.message}</span>
                </p>
                <button type="button" onClick={() => setBanner(null)} className="min-h-[2.75rem] shrink-0 rounded-xl px-3.5 text-[15px] font-semibold underline underline-offset-2">
                  {t("Tutup", "Close")}
                </button>
              </div>
            ) : null}
            {board.cancellations.length > 0 && (
              <CancelBanners cancellations={withCode(board.cancellations)} tickets={tickets} notices={notices} busy={busy} onAck={(tk) => void move(tk, "done")} />
            )}

            {tickets.length === 0 && board.cancellations.length === 0 ? (
              <div className="flex flex-1 items-center justify-center px-4 py-8">
                <div className="w-full max-w-[30rem] text-center">
                  {/* Live status leads (it is the point of an idle kitchen screen), then the quiet title. */}
                  {stale ? (
                    <p className={`${styles.emptyMetaPill} ${styles.emptyMetaPillWarn}`} role="status">
                      <IconPlugOff className="h-4 w-4 shrink-0" />
                      <span>
                        {t(
                          "Koneksi terputus — pesanan baru mungkin belum tampil",
                          "Connection lost — newer orders may not be shown yet"
                        )}
                      </span>
                    </p>
                  ) : (
                    <p className={`${styles.emptyMetaPill} ${audible ? "" : styles.emptyMetaPillWarn}`} role="status">
                      <span className={`${styles.emptyLiveDot} ${audible ? "" : styles.emptyLiveDotWarn}`} aria-hidden />
                      <span>
                        {t("Siap menerima pesanan", "Listening for orders")}
                        {" · "}
                        {soundLabel}
                      </span>
                    </p>
                  )}
                  <h1 className="display-voice mt-4 text-[2.25rem] font-semibold leading-tight tracking-[-0.025em] xl:text-[2.5rem]">
                    {t("Antrean kosong", "Queue is empty")}
                  </h1>
                  <p className="ink-soft mt-2 text-balance text-base leading-relaxed">
                    {t(
                      "Pesanan yang sudah dibayar atau dikirim kasir muncul di sini otomatis, yang terlama di atas.",
                      "Paid orders and orders sent by the till appear here automatically, oldest first."
                    )}
                  </p>
                  {board.history.length > 0 ? (() => {
                    const last = board.history[0];
                    const lastHead = kitchenHeading(last, lang);
                    return (
                      <button type="button" onClick={() => setTab("history")} className={styles.lastRecallBtn}>
                        <div className="min-w-0 flex-1">
                          <p className="flex items-center gap-2 text-[15px] font-semibold tabular-nums">
                            <span className={`${styles.brandNum} truncate font-bold`}>{lastHead.main}</span>
                            <span className="ink-faint shrink-0 text-xs font-medium">
                              {t("Terakhir diserahkan", "Last handed over")}
                            </span>
                          </p>
                          <p className="ink-soft mt-0.5 truncate text-sm">{lineText(last.lines)}</p>
                        </div>
                        <span className="ink-soft shrink-0 text-sm font-semibold tabular-nums">
                          {last.state_since ? clockTime(last.state_since, lang) : ""}
                        </span>
                        <IconChevronRight className="ink-faint h-5 w-5 shrink-0" />
                      </button>
                    );
                  })() : null}
                </div>
              </div>
            ) : (
              <div ref={lanesRef} className={`${styles.lanes} grid flex-1 grid-cols-1 gap-3 md:grid-cols-2 md:grid-rows-[auto_1fr] lg:grid-cols-3 lg:grid-rows-none xl:gap-4`}>
                {columns.map((col) => {
                  const inCol = pickedFirst(byOldest(tickets.filter((tk) => tk.state === col.state)));
                  const portions = portionCount(inCol, col.state === "ready");
                  const dotClass =
                    col.state === "new"
                      ? styles.laneDotNew
                      : col.state === "preparing"
                        ? styles.laneDotPrep
                        : styles.laneDotReady;
                  const countClass =
                    inCol.length === 0
                      ? styles.laneCountEmpty
                      : col.state === "new"
                        ? styles.laneCountNew
                        : col.state === "ready"
                          ? styles.laneCountReady
                          : "";
                  return (
                    <section key={col.state} aria-label={col.title} className={`${styles.lane} ${col.state === "new" ? "md:row-span-2 lg:row-span-1" : ""}`}>
                      <div className={styles.laneHead}>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className={`${styles.laneDot} ${dotClass}`} aria-hidden />
                            <h2 className="text-[17px] font-semibold tracking-[-0.015em] xl:text-[18px]">{col.title}</h2>
                            <span className={`${styles.laneCount} ${countClass} tabular-nums`}>{inCol.length}</span>
                          </div>
                          <p className={styles.laneHint}>{col.hint}</p>
                        </div>
                        {portions > 0 ? (
                          <p className="ink-soft mt-0.5 shrink-0 text-[14.5px] font-semibold tabular-nums">
                            {formatQty(portions, lang)} {portions === 1 ? t("item", "item") : t("item", "items")}
                          </p>
                        ) : null}
                      </div>
                      <div data-lane className="min-h-0 flex-1 overflow-y-auto px-2 pb-1.5 xl:px-2.5 xl:pb-2">
                        {inCol.length === 0 ? (
                          <p className={styles.laneEmpty}>{col.empty}</p>
                        ) : (
                          // A gap, not `space-y`: that rule has the browser work out every ticket's style again when one leaves.
                          <ul className="flex flex-col gap-2 xl:gap-2.5">
                            {inCol.map((tk) => (
                              <li key={tk.order_id}>
                                <TicketCard
                                  ticket={tk}
                                  now={now}
                                  busy={!!busy[tk.order_id]}
                                  ticking={!!ticking[tk.order_id]}
                                  notice={notices[tk.order_id]}
                                  isFresh={Boolean(freshIds[tk.order_id])}
                                  focusItemKey={activeFocusKey}
                                  onMove={onMove}
                                  onToggle={onToggle}
                                />
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

function lineText(lines: KitchenLine[]) {
  return lines.map((l) => `${formatQty(l.quantity)}× ${l.size ? `${l.item_name} ${l.size}` : l.item_name || l.name}`).join(", ");
}
