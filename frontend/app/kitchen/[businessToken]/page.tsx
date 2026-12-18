"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import type { PosBusiness, StaffLite } from "@/components/pos/StaffDoor";
import { KitchenBootError, KitchenLoading, KitchenPinPad, KitchenStaffPicker } from "./KitchenDoor";
import { IconAlert, IconCheck, IconChevronRight, IconLock, IconPlugOff } from "@/components/icons";
import { SlideIndicator } from "@/components/motion";
import { BrandMark } from "@/components/ui";
import { formatQty } from "@/lib/format";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { clockTime, minutesSince, orderHeading, orderLabel, serviceLabel, waitLabel, type KitchenBoard, type KitchenLine, type KitchenTicket, type PrepState } from "@/lib/pos";
import { AllDayRail, allDayKey } from "./AllDayRail";
import { IconRefresh, IconStop, IconVolumeOff, IconVolumeOn } from "./KitchenIcons";
import { playCancelChime, playNewOrderChime, unlockAudio } from "./sound";
import { TicketCard } from "./TicketCard";
import styles from "./kitchen.module.css";

// Kitchen display (M11-T2, svc-4/7). Same pairing link as the till, a
// different page. Paid orders only, oldest first, in the order the work
// happens: Baru -> Disiapkan -> Siap diambil -> Diserahkan. Every move sends
// the state this screen was showing, so two screens cannot skip a step for
// each other. Polled every few seconds; a kitchen's wifi is not to be trusted
// with a socket, and a failed refresh keeps the last board on screen.

const KITCHEN_TOKEN_KEY = "wp_kitchen_token";
const KITCHEN_SOUND_KEY = "wp_kitchen_sound";

export default function KitchenPage() {
  const { syncLang, t } = useLang();
  const params = useParams<{ businessToken: string }>();
  const pairingToken = params.businessToken;
  const [business, setBusiness] = useState<PosBusiness | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [staff, setStaff] = useState<StaffLite | null>(null);
  const [pin, setPin] = useState("");
  const [shake, setShake] = useState(false);
  // Why the last try failed when it was not simply the wrong PIN (a cooldown).
  const [loginNotice, setLoginNotice] = useState<string | undefined>(undefined);
  const [token, setToken] = useState<string | null>(null);
  const [staffName, setStaffName] = useState("");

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
    api<PosBusiness>(`/pos/business/${pairingToken}`)
      .then((b) => {
        syncLang(b.language_preference);
        const en = normalizeLang(b.language_preference) === "en";
        document.title = en ? `${b.business_name} Kitchen` : `Dapur ${b.business_name}`;
        setBusiness(b);
      })
      .catch((e: unknown) =>
        setBootError(
          e instanceof ApiError
            ? e.detail
            : getActiveLang() === "en"
              ? "Could not connect to the server."
              : "Tidak bisa terhubung ke server."
        )
      );
  }, [pairingToken, syncLang]);

  async function login(who: StaffLite, entered: string) {
    try {
      const res = await api<{ token: string; staff_name: string; business_name: string }>("/pos/login", {
        body: { pairing_token: pairingToken, staff_id: who.id, pin: entered },
      });
      localStorage.setItem(KITCHEN_TOKEN_KEY, res.token);
      localStorage.setItem(`${KITCHEN_TOKEN_KEY}:name`, res.staff_name);
      setToken(res.token);
      setStaffName(res.staff_name);
      setPin("");
      setLoginNotice(undefined);
    } catch (e: unknown) {
      if (e instanceof ApiError && e.status === 401 && /^(Perangkat ini|This device)/i.test(e.detail)) {
        // Re-paired while open: no PIN will work here again (as on the till).
        setBootError(e.detail);
        return;
      }
      if (!(e instanceof ApiError)) {
        setLoginNotice(t("Tidak bisa terhubung ke server — periksa Wi-Fi, lalu coba lagi.", "Could not connect to the server — check Wi-Fi and try again."));
      } else {
        setLoginNotice(e.status === 429 ? e.detail : undefined);
      }
      setPin("");
      setShake(true);
      window.setTimeout(() => setShake(false), 500);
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
    return <Board token={token} businessName={business?.business_name ?? ""} staffName={staffName} onLock={lock} onExpired={lock} />;
  }

  if (!business) {
    return <KitchenLoading />;
  }

  // The same door as the till: who is on, then their PIN on the pad.
  if (!staff) {
    return (
      <KitchenStaffPicker
        business={business}
        onPick={(s) => {
          setStaff(s);
          setPin("");
          setLoginNotice(undefined);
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
        setLoginNotice(undefined);
      }}
      onDigit={(d) => {
        if (pin.length >= 4) return;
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
  onExpired: () => void;
}) {
  const { lang, syncLang, t } = useLang();
  const [board, setBoard] = useState<KitchenBoard | null>(null);
  const [tab, setTab] = useState<"queue" | "history">("queue");
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  // A refused move can take its card off the board (another screen handed it
  // over), so the explanation also lives above the columns for a while.
  const [banner, setBanner] = useState<string | null>(null);
  const bannerTimer = useRef<number | undefined>(undefined);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [lastOk, setLastOk] = useState<number | null>(null);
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

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const data = await api<KitchenBoard>("/pos/kitchen/board", { token });
      syncLang(data.language_preference);

      // Detect newly arrived paid orders & cancellations after the first board load.
      const nextTicketIds = new Set(data.tickets.map((tk) => tk.order_id));
      const nextCancelIds = new Set(data.cancellations.map((tk) => tk.order_id));
      if (seenTicketIds.current !== null) {
        const added = data.tickets.filter((tk) => !seenTicketIds.current!.has(tk.order_id));
        if (added.length > 0) {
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
      }
      if (seenCancelIds.current !== null) {
        const addedCancels = data.cancellations.filter((tk) => !seenCancelIds.current!.has(tk.order_id));
        if (addedCancels.length > 0 && soundOnRef.current) {
          playCancelChime();
        }
      }
      seenTicketIds.current = nextTicketIds;
      seenCancelIds.current = nextCancelIds;

      setBoard(data);
      setOffset(new Date(data.server_time).getTime() - Date.now());
      setLastOk(Date.now());
      setFetchError(null);
    } catch (e: unknown) {
      if (e instanceof ApiError && e.status === 401) onExpired();
      // Keep the last board on screen: a failed refresh must never look like an empty kitchen.
      setFetchError(e instanceof ApiError ? e.detail : t("Tidak bisa terhubung ke server", "Could not connect to the server"));
    } finally {
      inFlight.current = false;
    }
  }, [token, onExpired, syncLang, t]);

  useEffect(() => {
    void load();
    const poll = setInterval(() => void load(), 4000);
    const clock = setInterval(() => setTick((n) => n + 1), 15000);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [load]);

  const now = Date.now() + offset;
  const staleSeconds = lastOk ? Math.floor((Date.now() - lastOk) / 1000) : null;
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

  function announce(message: string) {
    setBanner(message);
    window.clearTimeout(bannerTimer.current);
    bannerTimer.current = window.setTimeout(() => setBanner(null), 8000);
  }

  function replaceTicket(updated: KitchenTicket) {
    setBoard((b) => {
      if (!b) return b;
      const tickets =
        updated.state === "done" ? b.tickets.filter((t) => t.order_id !== updated.order_id) : b.tickets.map((t) => (t.order_id === updated.order_id ? updated : t));
      return { ...b, tickets, cancellations: b.cancellations.filter((t) => t.order_id !== updated.order_id) };
    });
  }

  /** One tap, one move. The state the tablet was showing goes with it, so a
   *  second tablet that already moved the ticket wins and this one is told. */
  async function move(ticket: KitchenTicket, state: PrepState) {
    if (busy[ticket.order_id]) return;
    unlockAudio();
    setBusy((b) => ({ ...b, [ticket.order_id]: true }));
    notify(ticket.order_id, null);
    try {
      const updated = await api<KitchenTicket>(`/pos/kitchen/${ticket.order_id}/state`, {
        token,
        body: ticket.status === "completed" ? { state, expected: ticket.state } : { state },
      });
      replaceTicket(updated);
    } catch (e: unknown) {
      const message = e instanceof ApiError ? e.detail : t("Belum tersimpan — periksa koneksi, lalu coba lagi.", "Not saved — check connection and try again.");
      notify(ticket.order_id, message);
      announce(`${orderLabel(ticket, lang)}: ${message}`);
      void load();
    } finally {
      setBusy((b) => ({ ...b, [ticket.order_id]: false }));
    }
  }

  async function toggleLine(ticket: KitchenTicket, line: KitchenLine) {
    if (!line.line_id || busy[ticket.order_id] || ticket.state === "ready") return;
    unlockAudio();
    setBusy((b) => ({ ...b, [ticket.order_id]: true }));
    notify(ticket.order_id, null);
    try {
      const updated = await api<KitchenTicket>(`/pos/kitchen/${ticket.order_id}/lines/${line.line_id}`, { token, body: { done: !line.done } });
      replaceTicket(updated);
    } catch (e: unknown) {
      const message = e instanceof ApiError ? e.detail : t("Belum tersimpan — coba lagi.", "Not saved — try again.");
      notify(ticket.order_id, message);
      announce(`${orderLabel(ticket, lang)}: ${message}`);
      void load();
    } finally {
      setBusy((b) => ({ ...b, [ticket.order_id]: false }));
    }
  }

  const columns: { state: PrepState; title: string; empty: string }[] = [
    { state: "new", title: t("Baru", "New"), empty: t("Tidak ada pesanan baru", "No new orders") },
    { state: "preparing", title: t("Disiapkan", "Preparing"), empty: t("Belum ada yang dimasak", "Nothing preparing") },
    { state: "ready", title: t("Siap diambil", "Ready"), empty: t("Belum ada yang siap", "Nothing ready") },
  ];
  const tickets = board?.tickets ?? [];
  const activeFocusKey =
    focusItemKey &&
    tickets.some(
      (tk) => tk.state !== "ready" && tk.lines.some((l) => !l.done && allDayKey(l) === focusItemKey)
    )
      ? focusItemKey
      : null;
  const historyCount = board?.history.length ?? 0;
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
        <div className="mx-auto flex h-full max-w-[1720px] items-center gap-3 px-3 sm:px-4 xl:gap-5 xl:px-5">
          <div className="flex min-w-0 items-center gap-2.5 xl:gap-3">
            {businessName ? (
              <BrandMark
                name={businessName}
                showWordmark={isPoernama}
                size="sm"
                className={
                  isPoernama
                    ? "!w-[104px] shrink-0 text-[color:var(--shell-ink)] xl:!w-[122px]"
                    : "max-w-[9.5rem] shrink-0 !text-[1.0625rem] text-[color:var(--shell-ink)] xl:max-w-[12rem] xl:!text-[1.2rem]"
                }
              />
            ) : null}
            <span className={styles.shellDivider} aria-hidden />
            <p className="max-w-[9.5rem] truncate text-[14px] text-[color:var(--shell-ink-soft)] xl:max-w-[14rem] xl:text-[15px]">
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

          <div className="ml-auto flex shrink-0 items-center gap-2 xl:gap-2.5">
            {recentNewCount > 0 && tab === "queue" ? (
              <span className={`${styles.arrivalChip} tabular-nums`} aria-live="polite">
                +{recentNewCount} {t("baru", "new")}
              </span>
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
              aria-pressed={soundOn}
              aria-label={soundOn ? t("Suara pesanan aktif — ketuk untuk bisukan", "Order chime on — tap to mute") : t("Suara pesanan bisu — ketuk untuk aktifkan", "Order chime muted — tap to enable")}
              title={soundOn ? t("Suara aktif", "Chime on") : t("Suara bisu", "Chime muted")}
              className={`${styles.shellIconBtn} ${soundOn ? "" : styles.shellIconBtnMuted}`}
            >
              {soundOn ? <IconVolumeOn className="h-[19px] w-[19px]" /> : <IconVolumeOff className="h-[19px] w-[19px]" />}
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
              title={t("Kunci layar dapur", "Lock kitchen screen")}
            >
              <IconLock className="h-[17px] w-[17px]" />
              <span>{t("Kunci", "Lock")}</span>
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
                {lastOk
                  ? t(
                      `Menampilkan data terakhir pukul ${clockTime(new Date(lastOk + offset).toISOString(), lang)} · mencoba lagi otomatis`,
                      `Showing last update at ${clockTime(new Date(lastOk + offset).toISOString(), lang)} · retrying automatically`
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

      <div className="mx-auto flex min-h-0 w-full max-w-[1720px] flex-1 flex-col px-3 py-3 sm:px-4 xl:px-5 xl:py-3.5">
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
                <button type="button" onClick={() => void load()} className="btn-accent mt-6 min-h-[3.25rem] px-6 text-base">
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
            <History tickets={board.history} now={now} />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {banner && (
              <div role="alert" className="notice notice-warn mb-3 flex shrink-0 items-center justify-between gap-3 text-[15px]">
                <p className="flex min-w-0 items-center gap-2.5">
                  <IconAlert className="h-5 w-5 shrink-0" />
                  <span className="min-w-0">{banner}</span>
                </p>
                <button type="button" onClick={() => setBanner(null)} className="min-h-[2.5rem] shrink-0 rounded-xl px-3 text-sm font-semibold underline underline-offset-2">
                  {t("Tutup", "Close")}
                </button>
              </div>
            )}
            {board.cancellations.length > 0 && (
              <section aria-label={t("Pesanan dibatalkan", "Cancelled orders")} className="mb-3 shrink-0 space-y-2">
                {board.cancellations.map((tk) => {
                  const head = orderHeading(tk, lang);
                  return (
                    <div key={tk.order_id} role="alert" className={styles.cancelBanner}>
                      <span className={styles.cancelStopTag}>
                        <IconStop className="h-[18px] w-[18px]" />
                        <span>{t("Hentikan", "Stop")}</span>
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-[1.1875rem] font-bold leading-tight tracking-[-0.015em] tabular-nums xl:text-[1.3125rem]">
                          {head.main}
                          {head.sub ? ` · ${head.sub}` : ""}{" "}
                          {tk.status === "refunded" ? t("dikembalikan", "refunded") : t("dibatalkan", "voided")}
                        </p>
                        <p className="mt-0.5 text-[15.5px] font-semibold leading-snug xl:text-[16.5px]">
                          {lineText(tk.lines)}
                        </p>
                        {(tk.reversed_by || tk.reversal_reason) ? (
                          <p className={styles.cancelMeta}>
                            {[
                              tk.reversed_by ? `${t("Disetujui", "Approved by")} ${tk.reversed_by}` : null,
                              tk.reversal_reason ? `${t("Alasan:", "Reason:")} ${tk.reversal_reason}` : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        ) : null}
                        {notices[tk.order_id] ? <p className="mt-1 text-sm font-semibold underline">{notices[tk.order_id]}</p> : null}
                      </div>
                      <button
                        type="button"
                        onClick={() => move(tk, "done")}
                        disabled={busy[tk.order_id]}
                        className={styles.cancelAck}
                      >
                        {busy[tk.order_id] ? t("Menyimpan…", "Saving…") : t("Oke, mengerti", "Got it")}
                      </button>
                    </div>
                  );
                })}
              </section>
            )}

            {tickets.length === 0 && board.cancellations.length === 0 ? (
              <div className="flex flex-1 items-center justify-center px-4 py-8">
                <div className="w-full max-w-[30rem] text-center">
                  <span className={`${styles.emptyDisc} ${stale ? styles.emptyDiscWarn : ""}`}>
                    {stale ? <IconPlugOff className="h-8 w-8" /> : <IconCheck className="h-8 w-8" />}
                  </span>
                  <h1 className="display-voice mt-5 text-[1.875rem] font-semibold leading-tight tracking-[-0.025em] xl:text-[2.125rem]">
                    {t("Antrean kosong", "Queue is empty")}
                  </h1>
                  <p className="ink-soft mt-2 text-base leading-relaxed">
                    {t(
                      "Pesanan yang sudah dibayar muncul di sini otomatis, yang terlama di atas.",
                      "Paid orders appear here automatically, oldest first."
                    )}
                  </p>
                  {stale ? (
                    <p className={`${styles.emptyMetaPill} ${styles.emptyMetaPillWarn}`} role="status">
                      {t(
                        "Koneksi terputus — pesanan baru mungkin belum tampil",
                        "Connection lost — newer orders may not be shown yet"
                      )}
                    </p>
                  ) : (
                    <p className={styles.emptyMetaPill} role="status">
                      <span className={styles.emptyLiveDot} aria-hidden />
                      <span>
                        {t("Siap menerima pesanan", "Listening for paid orders")}
                        {" · "}
                        {soundOn ? t("Suara aktif", "Chime on") : t("Suara bisu", "Chime muted")}
                      </span>
                    </p>
                  )}
                  {board.history.length > 0 ? (() => {
                    const last = board.history[0];
                    const lastHead = orderHeading(last, lang);
                    return (
                      <button type="button" onClick={() => setTab("history")} className={styles.lastRecallBtn}>
                        <div className="min-w-0 flex-1">
                          <p className="flex items-center gap-2 text-[15px] font-semibold tabular-nums">
                            <span className="truncate font-bold">{lastHead.main}</span>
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
              <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3 xl:gap-4">
                {columns.map((col) => {
                  const inCol = tickets.filter((tk) => tk.state === col.state);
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
                    <section key={col.state} aria-label={col.title} className={styles.lane}>
                      <div className={styles.laneHead}>
                        <div className="flex items-center gap-2">
                          <span className={`${styles.laneDot} ${dotClass}`} aria-hidden />
                          <h2 className="text-[17px] font-semibold tracking-[-0.015em] xl:text-[18px]">{col.title}</h2>
                          <span className={`${styles.laneCount} ${countClass} tabular-nums`}>{inCol.length}</span>
                        </div>
                        {portions > 0 ? (
                          <p className="ink-soft text-[13px] font-medium tabular-nums">
                            {formatQty(portions, lang)} {portions === 1 ? t("item", "item") : t("item", "items")}
                          </p>
                        ) : null}
                      </div>
                      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 xl:px-3">
                        {inCol.length === 0 ? (
                          <p className={styles.laneEmpty}>{col.empty}</p>
                        ) : (
                          <ul className="space-y-2.5 xl:space-y-3">
                            {inCol.map((tk) => (
                              <li key={tk.order_id}>
                                <TicketCard
                                  ticket={tk}
                                  now={now}
                                  busy={!!busy[tk.order_id]}
                                  notice={notices[tk.order_id]}
                                  isFresh={Boolean(freshIds[tk.order_id])}
                                  focusItemKey={activeFocusKey}
                                  onMove={move}
                                  onToggle={toggleLine}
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

function History({ tickets, now }: { tickets: KitchenTicket[]; now: number }) {
  const { lang, t } = useLang();
  if (tickets.length === 0) {
    return (
      <div className="mx-auto mt-16 max-w-md text-center">
        <p className="text-[22px] font-semibold tracking-[-0.02em]">{t("Belum ada yang diserahkan", "Nothing handed over yet")}</p>
        <p className="ink-soft mt-1">{t("Pesanan yang sudah diserahkan dalam 12 jam terakhir tercatat di sini.", "Orders handed over in the last 12 hours appear here.")}</p>
      </div>
    );
  }
  return (
    <ul className="glass-card mx-auto max-w-3xl overflow-hidden p-0">
      {tickets.map((tk, i) => {
        const head = orderHeading(tk, lang);
        return (
        <li key={tk.order_id} className={`flex items-start gap-4 px-5 py-3.5 ${i > 0 ? "hairline-t" : ""}`}>
          <p className="w-28 shrink-0 text-[17px] font-semibold leading-tight tabular-nums">
            {head.main}
            {head.sub && <span className="ink-soft block text-[13px] font-medium">{head.sub}</span>}
          </p>
          <div className="min-w-0 flex-1">
            <p className="text-[15px] leading-snug">{lineText(tk.lines)}</p>
            <p className="ink-soft text-[13px]">
              {tk.order_type === "dine_in" ? tk.table_label || t("Makan di sini", "Dine-in") : serviceLabel(tk.order_type, lang)}
              {tk.guest_name ? ` · ${tk.guest_name}` : ""}
            </p>
          </div>
          <div className="shrink-0 text-right">
            {tk.status !== "completed" ? (
              <span className="pill-bad">{tk.status === "refunded" ? t("Dikembalikan", "Refunded") : t("Dibatalkan", "Voided")}</span>
            ) : (
              <p className="text-sm font-medium tabular-nums">{tk.state_since ? clockTime(tk.state_since, lang) : ""}</p>
            )}
            <p className="ink-faint text-xs">
              {tk.state_since
                ? minutesSince(tk.state_since, now) < 1
                  ? t("baru saja", "just now")
                  : `${waitLabel(minutesSince(tk.state_since, now), lang)}${t(" lalu", " ago")}`
                : ""}
              {tk.state_by ? ` · ${tk.state_by}` : ""}
            </p>
          </div>
        </li>
        );
      })}
    </ul>
  );
}
