"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { PinPad, StaffPicker, type PosBusiness, type StaffLite } from "@/components/pos/StaffDoor";
import { IconAlert, IconCheck, IconLock, IconNote, IconPlugOff, IconRefresh } from "@/components/icons";
import { MoonSpinner } from "@/components/motion";
import { BrandMark, Skeleton } from "@/components/ui";
import { formatQty } from "@/lib/format";
import { getActiveLang, normalizeLang, useLang } from "@/lib/i18n";
import { clockTime, minutesSince, orderHeading, orderLabel, serviceLabel, waitLabel, type KitchenBoard, type KitchenLine, type KitchenTicket, type PrepState } from "@/lib/pos";

// Kitchen display (M11-T2, svc-4/7). Same pairing link as the till, a
// different page. Paid orders only, oldest first, in the order the work
// happens: Baru -> Disiapkan -> Siap diambil -> Diserahkan. Every move sends
// the state this screen was showing, so two screens cannot skip a step for
// each other. Polled every few seconds; a kitchen's wifi is not to be trusted
// with a socket, and a failed refresh keeps the last board on screen.

const KITCHEN_TOKEN_KEY = "wp_kitchen_token";

export default function KitchenPage() {
  const { isEn, syncLang, t } = useLang();
  const params = useParams<{ businessToken: string }>();
  const pairingToken = params.businessToken;
  const [business, setBusiness] = useState<PosBusiness | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [booting, setBooting] = useState(false);
  const [staff, setStaff] = useState<StaffLite | null>(null);
  const [pin, setPin] = useState("");
  const [shake, setShake] = useState(false);
  // Why the last try failed when it was not simply the wrong PIN (a cooldown).
  const [loginNotice, setLoginNotice] = useState<string | undefined>(undefined);
  const [token, setToken] = useState<string | null>(null);
  const [staffName, setStaffName] = useState("");

  const bootKitchen = useCallback(async () => {
    setBooting(true);
    try {
      const b = await api<PosBusiness>(`/pos/business/${pairingToken}`);
      syncLang(b.language_preference);
      const en = normalizeLang(b.language_preference) === "en";
      document.title = en ? `${b.business_name} Kitchen` : `Dapur ${b.business_name}`;
      setBusiness(b);
      setBootError(null);
    } catch (e: unknown) {
      setBootError(
        e instanceof ApiError
          ? e.detail
          : getActiveLang() === "en"
            ? "Could not connect to the server — check kitchen Wi-Fi and try again."
            : "Tidak bisa terhubung ke server — periksa Wi-Fi layar dapur, lalu coba lagi."
      );
    } finally {
      setBooting(false);
    }
  }, [pairingToken, syncLang]);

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
    void bootKitchen();
  }, [bootKitchen]);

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
      <main className="flex min-h-screen flex-col items-center justify-center px-6 py-10 text-center">
        <div className="mb-6 flex justify-center">
          <BrandMark size="sm" showWordmark={!isEn} name={isEn ? "Kitchen Display" : "Poernama"} className={isEn ? "" : "!w-[144px]"} />
        </div>
        <div className="glass-card w-full max-w-md px-8 py-9" role="alert">
          <span
            className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl"
            style={{ background: "var(--bad-bg)", color: "var(--bad)" }}
            aria-hidden
          >
            <IconPlugOff className="h-6 w-6" />
          </span>
          <h1 className="mt-4 text-xl font-semibold tracking-[-0.015em]">
            {t("Layar dapur tidak bisa dibuka", "Kitchen display unavailable")}
          </h1>
          <p className="ink-soft mx-auto mt-2 max-w-xs text-[15px] leading-relaxed">{bootError}</p>
          <button
            type="button"
            onClick={() => void bootKitchen()}
            disabled={booting}
            className="btn-accent mt-6 min-h-[3.25rem] w-full py-3"
          >
            {booting ? (
              <>
                <MoonSpinner /> {t("Menghubungkan…", "Reconnecting…")}
              </>
            ) : (
              <>
                <IconRefresh className="h-4 w-4" /> {t("Coba lagi", "Try again")}
              </>
            )}
          </button>
        </div>
      </main>
    );
  }

  if (token) {
    return <Board token={token} businessName={business?.business_name ?? ""} staffName={staffName} onLock={lock} onExpired={lock} />;
  }

  if (!business) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center px-6 text-center">
        <BrandMark size="sm" showWordmark={!isEn} name={isEn ? "Kitchen Display" : "Poernama"} className={`mb-6 ${isEn ? "" : "!w-[144px]"}`} />
        <div className="glass-card flex min-w-[18rem] flex-col items-center px-8 py-7" role="status" aria-busy="true">
          <MoonSpinner className="h-6 w-6 text-[color:var(--ink)]" />
          <p className="mt-3.5 text-base font-semibold tracking-[-0.01em]">{t("Menyiapkan layar dapur…", "Preparing kitchen display…")}</p>
          <p className="ink-soft mt-1 text-sm">{t("Menghubungkan ke antrean pesanan.", "Connecting to the order queue.")}</p>
        </div>
      </main>
    );
  }

  // The same door as the till: who is on, then their PIN on the pad.
  if (!staff) {
    return (
      <StaffPicker
        business={business}
        title={t("Siapa yang jaga dapur?", "Who's in the kitchen?")}
        note={t("Layar dapur · masuk dengan PIN kasir", "Kitchen display · sign in with your staff PIN")}
        onPick={(s) => {
          setStaff(s);
          setPin("");
          setLoginNotice(undefined);
        }}
      />
    );
  }

  return (
    <PinPad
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
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const data = await api<KitchenBoard>("/pos/kitchen/board", { token });
      syncLang(data.language_preference);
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

  const columns: { state: PrepState; title: string; hint: string }[] = [
    { state: "new", title: t("Baru", "New"), hint: t("Sudah dibayar, belum dimulai", "Paid, not started yet") },
    { state: "preparing", title: t("Disiapkan", "Preparing"), hint: t("Centang item yang sudah jadi", "Check off completed items") },
    { state: "ready", title: t("Siap diambil", "Ready"), hint: t("Tunggu sampai diserahkan", "Waiting for handover") },
  ];
  const tickets = board?.tickets ?? [];

  return (
    <main className="min-h-[100dvh]">
      <header className="hairline-b sticky-bar sticky top-0 z-20">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-x-5 gap-y-2 px-4 py-2.5 sm:px-6">
          <div className="min-w-0">
            <p className="ink-faint truncate text-[12px] font-medium">{businessName}</p>
            <p className="truncate text-[17px] font-semibold tracking-[-0.015em]">{t("Dapur", "Kitchen")} · {staffName}</p>
          </div>
          <div className="segmented" role="tablist" aria-label={t("Tampilan dapur", "Kitchen view")}>
            <button role="tab" aria-selected={tab === "queue"} onClick={() => setTab("queue")} className="segmented-item min-h-[2.75rem] px-4">
              {t("Antrean", "Queue")} <span className="tabular-nums">{tickets.length}</span>
            </button>
            <button role="tab" aria-selected={tab === "history"} onClick={() => setTab("history")} className="segmented-item min-h-[2.75rem] px-4">
              {t("Sudah diserahkan", "Handed over")}
            </button>
          </div>
          <div className="ml-auto flex items-center gap-3">
            {board === null && !fetchError ? (
              <p className="ink-faint flex items-center gap-2 text-[13px] font-medium" role="status">
                <MoonSpinner className="h-3.5 w-3.5" />
                {t("Menghubungkan…", "Connecting…")}
              </p>
            ) : stale ? (
              <div
                className="inline-flex items-center gap-2 rounded-full py-1 pl-3.5 pr-1.5 text-[13px] font-medium"
                role="status"
                style={{ background: "var(--warn-bg)", color: "var(--warn)" }}
              >
                <span className="h-2 w-2 shrink-0 rounded-full bg-current" aria-hidden />
                <span>
                  {t("Koneksi terputus", "Connection lost")}
                  {lastOk ? ` · ${t("data dari", "as of")} ${clockTime(new Date(lastOk + offset).toISOString(), lang)}` : ""}
                </span>
                <button
                  type="button"
                  onClick={() => void load()}
                  className="inline-flex min-h-[2rem] items-center gap-1 rounded-full bg-[color:var(--surface)] px-3 py-1 text-xs font-semibold text-[color:var(--ink)] shadow-sm"
                >
                  <IconRefresh className="h-3.5 w-3.5" />
                  {t("Coba lagi", "Retry")}
                </button>
              </div>
            ) : (
              <p className="ink-faint flex items-center gap-2 text-[13px] font-medium" role="status">
                <span className="h-2 w-2 rounded-full" style={{ background: "var(--good)" }} />
                {t("Tersambung", "Connected")}
              </p>
            )}
            <button onClick={onLock} className="icon-btn ink-soft h-11 w-auto gap-1.5 rounded-xl px-3 text-sm" title={t("Kunci layar dapur", "Lock kitchen screen")}>
              <IconLock className="h-[18px] w-[18px]" /> {t("Kunci", "Lock")}
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-[1600px] px-4 pb-10 pt-4 sm:px-6">
        {board === null ? (
          fetchError ? (
            <div className="glass-card mx-auto mt-10 max-w-md px-8 py-10 text-center" role="alert">
              <span
                className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl"
                style={{ background: "var(--bad-bg)", color: "var(--bad)" }}
                aria-hidden
              >
                <IconPlugOff className="h-6 w-6" />
              </span>
              <h2 className="mt-4 text-xl font-semibold tracking-[-0.015em]">{t("Antrean belum bisa dimuat", "Could not load queue")}</h2>
              <p className="ink-soft mt-2 text-[15px] leading-relaxed">
                {fetchError}. {t("Pesanan tetap aman di server — periksa Wi-Fi dapur atau ketuk tombol di bawah.", "Orders are safe on the server — check kitchen Wi-Fi or tap below.")}
              </p>
              <p className="ink-faint mt-3 inline-flex items-center gap-2 text-xs">
                <MoonSpinner className="h-3.5 w-3.5" />
                {t("Mencoba ulang otomatis tiap 4 detik…", "Retrying automatically every 4 seconds…")}
              </p>
              <button type="button" onClick={() => void load()} className="btn-accent mt-5 min-h-[3.25rem] w-full px-6 py-3">
                <IconRefresh className="h-4 w-4" />
                {t("Coba sekarang", "Try now")}
              </button>
            </div>
          ) : (
            <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3" aria-busy="true">
              {columns.map((col) => (
                <section key={col.state} className="space-y-3">
                  <div className="flex items-baseline justify-between px-1">
                    <div>
                      <p className="text-[17px] font-semibold tracking-[-0.015em]">{col.title}</p>
                      <p className="ink-faint text-xs">{col.hint}</p>
                    </div>
                    <Skeleton className="h-6 w-8 rounded-full" />
                  </div>
                  {[0, 1].map((i) => (
                    <div key={i} className="glass-card space-y-3.5 p-5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1.5">
                          <Skeleton className="h-5 w-28 rounded-lg" />
                          <Skeleton className="h-3 w-20 rounded" />
                        </div>
                        <Skeleton className="h-6 w-14 rounded-full" />
                      </div>
                      <div className="hairline-t space-y-2.5 pt-3">
                        <Skeleton className="h-4 w-44 max-w-full rounded-lg" />
                        <Skeleton className="h-4 w-36 max-w-full rounded-lg" />
                        {i === 0 && <Skeleton className="h-4 w-28 rounded-lg" />}
                      </div>
                      <Skeleton className="mt-2 h-11 w-full rounded-full" />
                    </div>
                  ))}
                </section>
              ))}
            </div>
          )
        ) : tab === "history" ? (
          <History tickets={board.history} now={now} />
        ) : (
          <>
            {banner && (
              <p role="alert" className="notice notice-warn mb-4 flex items-center justify-between gap-3 text-[15px]">
                {banner}
                <button onClick={() => setBanner(null)} className="rounded-lg px-2 py-1 text-sm underline underline-offset-2">
                  {t("Tutup", "Close")}
                </button>
              </p>
            )}
            {board.cancellations.length > 0 && (
              <section aria-label={t("Pesanan dibatalkan", "Cancelled orders")} className="mb-4 space-y-2">
                {board.cancellations.map((tk) => (
                  <div key={tk.order_id} role="alert" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl px-4 py-3" style={{ background: "var(--bad-bg)", color: "var(--bad)" }}>
                    <IconAlert className="h-5 w-5 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="text-[17px] font-semibold">
                        {orderHeading(tk, lang).main}
                        {orderHeading(tk, lang).sub ? ` · ${orderHeading(tk, lang).sub}` : ""}{" "}
                        {tk.status === "refunded" ? t("dikembalikan", "refunded") : t("dibatalkan", "voided")} — {t("hentikan pembuatan", "stop making")}
                      </p>
                      <p className="text-sm">
                        {lineText(tk.lines)}
                        {tk.reversed_by ? ` · ${t("disetujui", "approved by")} ${tk.reversed_by}` : ""}
                        {tk.reversal_reason ? ` · ${t("alasan:", "reason:")} ${tk.reversal_reason}` : ""}
                      </p>
                      {notices[tk.order_id] && <p className="text-sm font-medium">{notices[tk.order_id]}</p>}
                    </div>
                    <button onClick={() => move(tk, "done")} disabled={busy[tk.order_id]} className="btn-quiet min-h-[2.75rem] px-4 text-sm" style={{ color: "var(--bad)" }}>
                      {t("Oke, mengerti", "Got it")}
                    </button>
                  </div>
                ))}
              </section>
            )}

            {tickets.length === 0 && board.cancellations.length === 0 ? (
              <div className="mx-auto mt-16 max-w-md text-center">
                <p className="text-[22px] font-semibold tracking-[-0.02em]">{t("Antrean kosong", "Queue is empty")}</p>
                <p className="ink-soft mt-1">
                  {t("Pesanan yang sudah dibayar muncul di sini otomatis, yang terlama di atas.", "Paid orders appear here automatically, oldest first.")}
                </p>
                {stale && (
                  <p className="mt-3 text-sm font-medium" style={{ color: "var(--warn)" }}>
                    {t("Koneksi sedang terputus — bisa jadi ada pesanan yang belum tampil.", "Connection lost — newer orders may not be shown yet.")}
                  </p>
                )}
              </div>
            ) : (
              <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
                {columns.map((col) => {
                  const inCol = tickets.filter((tk) => tk.state === col.state);
                  return (
                    <section key={col.state} aria-label={col.title} className="min-w-0">
                      <div className="mb-2.5 flex items-baseline justify-between px-1">
                        <h2 className="text-[17px] font-semibold">
                          {col.title} <span className="ink-faint font-normal tabular-nums">{inCol.length}</span>
                        </h2>
                        <p className="ink-faint hidden text-xs lg:block">{col.hint}</p>
                      </div>
                      {inCol.length === 0 ? (
                        <p className="ink-faint rounded-2xl px-4 py-6 text-center text-sm" style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}>
                          {t("Tidak ada", "None")}
                        </p>
                      ) : (
                        <ul className="space-y-3">
                          {inCol.map((tk) => (
                            <li key={tk.order_id}>
                              <TicketCard ticket={tk} now={now} busy={!!busy[tk.order_id]} notice={notices[tk.order_id]} onMove={move} onToggle={toggleLine} />
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}

function lineText(lines: KitchenLine[]) {
  return lines.map((l) => `${formatQty(l.quantity)}× ${l.size ? `${l.item_name} ${l.size}` : l.item_name || l.name}`).join(", ");
}

function TicketCard({
  ticket: tk,
  now,
  busy,
  notice,
  onMove,
  onToggle,
}: {
  ticket: KitchenTicket;
  now: number;
  busy: boolean;
  notice?: string;
  onMove: (t: KitchenTicket, s: PrepState) => void;
  onToggle: (t: KitchenTicket, l: KitchenLine) => void;
}) {
  const { lang, isEn, t } = useLang();
  const waited = minutesSince(tk.sold_at, now);
  // Relative, never a promised time: the longest-waiting tickets are marked,
  // the rest stay quiet.
  const level = waited >= 20 ? "long" : waited >= 10 ? "warm" : "fresh";
  const pending = tk.lines.filter((l) => !l.done).length;
  const multi = tk.lines.length > 1;
  const takeaway = tk.order_type !== "dine_in";
  const head = orderHeading(tk, lang);

  return (
    <article
      className="glass-card overflow-hidden p-0"
      style={level === "long" && tk.state !== "ready" ? { boxShadow: "0 0 0 1.5px var(--warn), var(--shadow-card)" } : undefined}
      aria-label={orderLabel(tk, lang)}
    >
      <div className="flex items-start justify-between gap-3 px-4 pb-2 pt-3.5">
        <div className="min-w-0">
          <p className="text-[30px] font-semibold leading-none tabular-nums tracking-[-0.025em]">{head.main}</p>
          {head.sub && <p className="mt-1 text-[17px] font-semibold tabular-nums">{head.sub}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span
              className="rounded-md px-2 py-0.5 text-[13px] font-semibold"
              style={takeaway ? { background: "var(--ink)", color: "var(--surface)" } : { background: "var(--fill)", color: "var(--ink)" }}
            >
              {tk.order_type === "dine_in" ? tk.table_label || t("Makan di sini", "Dine-in") : serviceLabel(tk.order_type, lang)}
            </span>
            {tk.batch_no > 0 && <span className="pill-warn text-[13px]">{t("TAMBAHAN", "ADD-ON")}</span>}
            {tk.guest_name && <span className="ink-soft truncate text-sm">{tk.guest_name}</span>}
          </div>
          {tk.delivery_address && <p className="ink-soft mt-1 text-sm">{tk.delivery_address}</p>}
        </div>
        <div className="shrink-0 text-right">
          <p
            className={`text-[17px] tabular-nums ${level === "fresh" ? "font-medium" : "font-semibold"}`}
            style={level === "fresh" ? undefined : { color: "var(--warn)" }}
          >
            {waitLabel(waited, lang)}
          </p>
          <p className="ink-faint text-xs tabular-nums">{t("bayar", "paid")} {clockTime(tk.sold_at, lang)}</p>
        </div>
      </div>

      <ul className="hairline-t">
        {tk.lines.map((l, i) => {
          const tickable = tk.state !== "ready" && !!l.line_id && multi;
          const body = (
            <>
              <span className="w-9 shrink-0 text-[22px] font-semibold leading-tight tabular-nums">{formatQty(l.quantity)}×</span>
              <span className="min-w-0 flex-1">
                <span className={`block text-[19px] font-semibold leading-tight ${l.done && tk.state === "preparing" ? "ink-faint line-through decoration-2" : ""}`}>
                  {l.item_name || l.name}
                  {l.size && <span className="font-medium"> · {l.size}</span>}
                </span>
                {l.modifiers.length > 0 && <span className="mt-0.5 block text-[16px] leading-snug">{l.modifiers.join(" · ")}</span>}
                {l.notes && (
                  <span className="mt-1 flex items-start gap-1.5 rounded-lg px-2 py-1 text-[15px] font-semibold leading-snug" style={{ background: "var(--warn-bg)", color: "var(--warn)" }}>
                    <IconNote className="mt-0.5 h-4 w-4 shrink-0" /> {l.notes}
                  </span>
                )}
              </span>
              {multi && tk.state !== "ready" && (
                <span
                  aria-hidden
                  className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                  style={l.done ? { background: "var(--good)", color: "#fff" } : { boxShadow: "inset 0 0 0 2px var(--hairline-strong)" }}
                >
                  {l.done && <IconCheck className="h-4 w-4" />}
                </span>
              )}
            </>
          );
          return (
            <li key={l.line_id ?? i} className={i > 0 ? "hairline-t" : ""}>
              {tickable ? (
                <button
                  role="checkbox"
                  aria-checked={l.done}
                  disabled={busy}
                  onClick={() => onToggle(tk, l)}
                  className="flex min-h-[3.5rem] w-full items-start gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[color:var(--row-hover)] active:bg-[color:var(--row-press)] disabled:cursor-wait"
                >
                  {body}
                </button>
              ) : (
                <div className="flex items-start gap-3 px-4 py-2.5">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
      {tk.note && (
        <p className="hairline-t px-4 py-2 text-[15px] font-semibold" style={{ color: "var(--warn)" }}>
          {t("Catatan pesanan:", "Order note:")} {tk.note}
        </p>
      )}

      <div className="hairline-t px-4 pb-4 pt-3">
        {notice && (
          <p role="alert" className="notice notice-warn mb-2 text-sm">
            {notice}
          </p>
        )}
        {tk.state === "new" && (
          <button onClick={() => onMove(tk, "preparing")} disabled={busy} className="btn-accent min-h-[3.25rem] w-full text-base">
            {busy ? t("Menyimpan…", "Saving…") : t("Mulai siapkan", "Start preparing")}
          </button>
        )}
        {tk.state === "preparing" && (
          <>
            <button
              onClick={() => onMove(tk, "ready")}
              disabled={busy || (multi && pending > 0)}
              className="btn-accent min-h-[3.25rem] w-full text-base"
            >
              {busy
                ? t("Menyimpan…", "Saving…")
                : multi && pending > 0
                  ? isEn
                    ? `${pending} ${pending === 1 ? "item" : "items"} remaining`
                    : `${pending} item belum selesai`
                  : t("Siap diambil", "Ready for pickup")}
            </button>
            {multi && pending > 0 && (
              <p className="ink-faint mt-1.5 text-center text-xs">{t("Ketuk tiap item yang sudah jadi", "Tap each item as it finishes")}</p>
            )}
          </>
        )}
        {tk.state === "ready" && (
          <>
            <button onClick={() => onMove(tk, "done")} disabled={busy} className="btn-quiet min-h-[3.25rem] w-full text-base font-semibold" style={{ boxShadow: "0 0 0 1.5px var(--good)" }}>
              {busy ? t("Menyimpan…", "Saving…") : t("Sudah diserahkan", "Handed over")}
            </button>
            <p className="ink-faint mt-1.5 text-center text-xs">
              {t("Siap sejak", "Ready since")} {tk.state_since ? clockTime(tk.state_since, lang) : t("tadi", "earlier")}
              {tk.state_by ? ` · ${tk.state_by}` : ""}
            </p>
          </>
        )}
      </div>
    </article>
  );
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
