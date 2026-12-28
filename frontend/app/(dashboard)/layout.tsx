"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { getOwnerToken, OWNER_TOKEN_KEY } from "@/lib/api";
import { disableDemo, isDemo } from "@/lib/demo";
import { setCafeClock } from "@/lib/cafe-clock";
import { useOwnerData } from "@/lib/hooks";
import { initials } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import { askFirst, hasUnsaved } from "@/lib/unsaved";
import type { AlertRow, Business, StaffMember } from "@/lib/types";
import { IconBell, IconBox, IconChart, IconChevronLeft, IconChevronRight, IconGear, IconHome, IconLogout, IconMore, IconSpark, IconUsers, IconWallet } from "@/components/icons";
import { SavedEarlier } from "@/components/SavedEarlier";
import { SettingsSubnav } from "@/components/SettingsSubnav";
import { useSteadyTaps } from "@/components/taps";
import { ThemeToggle } from "@/components/ThemeToggle";
import { BrandMark, Landscape, Sheet, Skeleton } from "@/components/ui";
import { UnsavedGate } from "@/components/UnsavedGate";
import { WhatsAppNotice } from "@/components/WhatsAppStatus";
import { Monogram } from "@/components/Wordmark";
import { SlideIndicator, travel, travelArrived } from "@/components/motion";
import "./dashboard.css";

/** Two groups, the way the owner uses them: what she looks at every day, and
 * what she sets up now and then. Keep `href` + `label` adjacent for the backend
 * contract test (`test_bot_points_to_real_pages.py`). */
const NAV_DAILY = [
  { href: "/overview", label: "Ringkasan", labelEn: "Overview", Icon: IconHome },
  { href: "/sales", label: "Penjualan", labelEn: "Sales", Icon: IconChart },
  { href: "/inventory", label: "Stok", labelEn: "Inventory", Icon: IconBox },
  { href: "/money", label: "Keuangan", labelEn: "Finances", Icon: IconWallet },
];
const NAV_MANAGE = [
  { href: "/customers", label: "Pelanggan", labelEn: "Customers", Icon: IconUsers },
  { href: "/promos", label: "Promo", labelEn: "Promos", Icon: IconSpark },
  { href: "/alerts", label: "Peringatan", labelEn: "Alerts", Icon: IconBell },
  { href: "/settings", label: "Pengaturan", labelEn: "Settings", Icon: IconGear },
];

const PRIMARY_MOBILE = NAV_DAILY;
const SECONDARY_MOBILE = NAV_MANAGE;

/** Under this width the side starts folded, until its button is pressed. */
const FOLD_UNDER = 1050;
const PHONE_UNDER = 768;
const FOLD_KEY = "wp_menu_folded";

/** The side folds to icons and back. The page glides to its new edge, with the
 * smallest overshoot, instead of jumping there. */
function useFold() {
  const [folded, setFolded] = useState(false);
  const rail = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);
  const chosen = useRef(false);
  const from = useRef<{ left: number; width: number } | null>(null);
  const running = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const kept = localStorage.getItem(FOLD_KEY);
    const fit = () => {
      if (window.innerWidth < PHONE_UNDER) chosen.current = false;
      if (!chosen.current) setFolded(window.innerWidth < FOLD_UNDER);
    };
    if (kept !== null && window.innerWidth >= PHONE_UNDER) {
      chosen.current = true;
      setFolded(kept === "1");
    }
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);

  const toggle = useCallback(() => {
    chosen.current = true;
    if (rail.current && main.current && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      from.current = { left: main.current.getBoundingClientRect().left, width: rail.current.offsetWidth };
    }
    localStorage.setItem(FOLD_KEY, folded ? "0" : "1");
    setFolded(!folded);
  }, [folded]);

  useLayoutEffect(() => {
    const start = from.current;
    from.current = null;
    if (!start || !rail.current || !main.current) return;
    running.current.forEach((a) => a.cancel());
    const move = start.left - main.current.getBoundingClientRect().left;
    const glide = [1, 0.91, 0.74, 0.53, 0.34, 0.19, 0.09, 0.03, 0, -0.008, 0];
    running.current = [
      main.current.animate(
        glide.map((v) => ({ marginLeft: `${move * v}px` })),
        { duration: 805 }
      ),
      rail.current.animate([{ width: `${start.width}px` }, { width: `${rail.current.offsetWidth}px` }], {
        duration: 360,
        easing: "cubic-bezier(.27,.89,.26,1)",
      }),
    ];
    if (!folded) {
      rail.current.querySelectorAll(".rail-links > a > span, .rail-who > div, .rail-sign a > *").forEach((el) => {
        running.current.push(
          el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 190, delay: 65, fill: "backwards" })
        );
      });
    }
  }, [folded]);

  return { folded, toggle, rail, main };
}

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const { isEn, syncLang, t } = useLang();
  const pathname = usePathname();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [demo, setDemo] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const { folded, toggle, rail, main } = useFold();
  const overRef = useRef<HTMLSpanElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);
  useSteadyTaps();

  useEffect(() => {
    if (!getOwnerToken() && !isDemo()) {
      router.replace("/login");
    } else {
      setDemo(isDemo());
      setReady(true);
    }
  }, [router]);

  useEffect(() => {
    if (ready) travelArrived();
  }, [ready]);

  useEffect(() => setMoreOpen(false), [pathname]);

  const business = useOwnerData<Business>(ready ? "/api/business" : null);
  useEffect(() => {
    if (business.data?.language_preference) {
      syncLang(business.data.language_preference);
    }
    if (business.data?.name) {
      document.title = business.data.name;
    }
  }, [business.data?.language_preference, business.data?.name, syncLang]);
  useEffect(() => setCafeClock(business.data), [business.data]);

  const staff = useOwnerData<StaffMember[]>(ready ? "/auth/staff" : null);
  const owner = (staff.data ?? []).find((s) => s.role === "owner");
  const alerts = useOwnerData<AlertRow[]>(ready ? "/api/alerts?limit=100" : null);
  const reloadAlerts = alerts.reload;
  useEffect(() => reloadAlerts(), [pathname, reloadAlerts]);
  const openRows = (alerts.data ?? []).filter((a) => !a.is_acknowledged);
  const openAlerts = openRows.length;
  /** How serious the worst open one is: the number and the dot take its colour. */
  const level = (openRows.some((a) => a.severity === "high") ? "high" : openRows.some((a) => a.severity === "medium") ? "medium" : "low") as AlertRow["severity"];

  if (!ready) return null;

  function logout() {
    const go = () => {
      disableDemo();
      localStorage.removeItem(OWNER_TOKEN_KEY);
      travel(() => router.replace("/login"));
    };
    if (hasUnsaved()) askFirst(go);
    else go();
  }

  const secondaryActive = SECONDARY_MOBILE.some(({ href }) => pathname.startsWith(href));
  const bizLoaded = !!business.data;
  const bizName = business.data?.name ?? "";
  const isCustomBiz = !bizLoaded || (bizName.trim().toLowerCase() !== "poernama" && business.data?.receipt_logo !== true);

  /** The lighter pane that follows the pointer down the menu. */
  function over(el: HTMLElement | null) {
    const pane = overRef.current;
    if (!pane) return;
    if (el) {
      pane.style.height = `${el.offsetHeight}px`;
      pane.style.transform = `translateY(${el.offsetTop}px)`;
    }
    pane.style.opacity = el && !el.hasAttribute("aria-current") ? "1" : "0";
  }

  /** Folded, the menu has no words: a note beside the pointer says them. */
  function hint(el: HTMLElement | null, text = "") {
    const note = hintRef.current;
    if (!note) return;
    if (!el || !folded) {
      note.style.opacity = "0";
      return;
    }
    const r = el.getBoundingClientRect();
    note.textContent = text;
    note.style.transform = `translate(${r.right + 23}px, ${r.top + r.height / 2 - 16}px)`;
    note.style.opacity = "1";
  }
  const hush = () => {
    over(null);
    hint(null);
  };

  const navLink = ({ href, label, labelEn, Icon }: (typeof NAV_DAILY)[number], n: number) => {
    const shown = isEn ? labelEn : label;
    const active = pathname.startsWith(href);
    const count = href === "/alerts" && openAlerts > 0 ? (openAlerts > 99 ? "99+" : openAlerts) : 0;
    const enter = (e: React.SyntheticEvent<HTMLElement>) => {
      over(e.currentTarget);
      hint(e.currentTarget, count ? `${shown}   ${count}` : shown);
    };
    return (
      <Link
        key={href}
        href={href}
        aria-label={count ? `${shown}, ${t(`${count} belum dibaca`, `${count} unread`)}` : shown}
        aria-current={active ? "page" : undefined}
        data-slide-active={active}
        style={{ ["--n" as string]: n }}
        onPointerEnter={enter}
        onFocus={enter}
        onClick={hush}
      >
        <Icon />
        <span>{shown}</span>
        {count !== 0 && <span className="rail-count" data-level={level}>{count}</span>}
      </Link>
    );
  };

  const home = bizName ? t(`${bizName} — ke Ringkasan`, `${bizName} — go to Overview`) : t("Ringkasan", "Overview");
  /** The sign: the café's own lettering, or the business's name set in type. */
  const sign = (small: boolean) =>
    !bizLoaded && business.loading ? (
      <Skeleton className={small ? "h-8 w-8 !rounded-xl" : "h-8 w-36 !rounded-xl"} />
    ) : small ? (
      bizLoaded && isCustomBiz ? (
        <span className="travel-sign text-lg font-semibold tracking-[-0.02em]">{initials(bizName)}</span>
      ) : (
        <Monogram className="wordmark-lit travel-sign w-[34px]" />
      )
    ) : (
      <BrandMark
        size="sm"
        lit
        name={bizLoaded ? business.data?.name : "Poernama"}
        showWordmark={bizLoaded ? business.data?.receipt_logo : true}
        className="wordmark travel-sign max-w-[86%]"
      />
    );
  const face = (
    <span className="avatar" title={owner?.name ?? t("Akun pemilik", "Owner account")}>
      {owner ? initials(owner.name) : <IconUsers className="h-4 w-4" />}
    </span>
  );
  const exit = (
    <button
      type="button"
      onClick={logout}
      onPointerEnter={(e) => hint(e.currentTarget, t("Keluar", "Sign out"))}
      onPointerLeave={() => hint(null)}
      aria-label={t("Keluar", "Sign out")}
      className="icon-btn"
    >
      <IconLogout className="h-[18px] w-[18px]" />
    </button>
  );
  const inSettings = pathname.startsWith("/settings");

  return (
    <div className="owner" data-folded={folded}>
      <Landscape />
      <aside className="rail" ref={rail}>
        <div className="rail-pane rail-sign">
          <Link href="/overview" aria-label={home}>
            {sign(folded)}
          </Link>
          <button
            type="button"
            className="rail-toggle"
            onClick={() => {
              hint(null);
              toggle();
            }}
            aria-expanded={!folded}
            aria-label={folded ? t("Buka menu", "Open menu") : t("Ciutkan menu", "Fold menu")}
          >
            <IconChevronLeft />
          </button>
        </div>

        <div className="rail-pane rail-menu" data-sub={inSettings && !folded} data-tour="nav">
          <nav
            className="rail-links has-slide"
            aria-label={t("Menu utama", "Main menu")}
            onPointerLeave={hush}
            onBlur={hush}
            onScroll={() => hint(null)}
          >
            <SlideIndicator className="rail-here" watch={`${pathname}:${folded}`} />
            <span className="rail-over" ref={overRef} aria-hidden />
            {NAV_DAILY.map((item, i) => navLink(item, i))}
            <hr />
            {NAV_MANAGE.map((item, i) => navLink(item, i + NAV_DAILY.length))}
          </nav>
          {inSettings && <SettingsSubnav />}
        </div>

        <div className="rail-pane rail-account">
          <div className="rail-who">
            {face}
            <div>
              <b>{owner?.name ?? (staff.loading ? "…" : t("Akun pemilik", "Owner account"))}</b>
              {owner && <small>{t("Pemilik", "Owner")}</small>}
            </div>
          </div>
          <ThemeToggle />
          {exit}
        </div>
      </aside>
      <div className="rail-hint" ref={hintRef} role="tooltip" />

      <div className="phone-top">
        <Link href="/overview" aria-label={home} className="rail-pane">
          <BrandMark
            size="sm"
            lit
            name={bizLoaded ? business.data?.name : "Poernama"}
            showWordmark={bizLoaded ? business.data?.receipt_logo : true}
            className={isCustomBiz && bizLoaded ? "travel-sign max-w-[86%]" : "travel-sign !w-[136px]"}
          />
        </Link>
        <div className="rail-pane">
          {face}
          <ThemeToggle />
          {exit}
        </div>
      </div>

      <main className="owner-main" ref={main}>
        {demo && (
          <div
            className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-full px-5 py-2.5 text-[13px] max-sm:rounded-2xl"
            style={{ background: "var(--fill)", color: "var(--ink)" }}
            role="status"
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden />
            <p className="min-w-0 flex-1 font-medium">
              {t(
                "Mode demo — semua angka di bawah ini data contoh, bukan data usaha asli.",
                "Demo mode — all figures below are sample data, not live business data."
              )}
            </p>
            <button onClick={logout} className="font-semibold underline decoration-1 underline-offset-[3px]">
              {t("Keluar mode demo", "Exit demo mode")}
            </button>
          </div>
        )}
        <WhatsAppNotice ready={ready} />
        {children}
      </main>
      <UnsavedGate />
      <SavedEarlier area="owner" />

      <div className="landscape landscape-front" data-top={inSettings} aria-hidden />

      <nav className="phone-bar rail-pane has-slide !fixed" aria-label={t("Menu utama", "Main menu")} data-tour="nav">
        <SlideIndicator className="phone-here" watch={`${pathname}:${secondaryActive}`} />
        {PRIMARY_MOBILE.map(({ href, label, labelEn, Icon }) => {
          const active = pathname.startsWith(href);
          return (
            <Link
              key={href}
              href={href}
              aria-current={active ? "page" : undefined}
              data-slide-active={active}
              className="phone-tab"
            >
              <Icon className="h-[21px] w-[21px]" />
              {isEn ? labelEn : label}
            </Link>
          );
        })}
        <button
          type="button"
          onClick={() => setMoreOpen(true)}
          aria-haspopup="dialog"
          data-slide-active={secondaryActive}
          className="phone-tab"
        >
          <IconMore className="h-[21px] w-[21px]" />
          {t("Lainnya", "More")}
          {openAlerts > 0 && <span className="bell-dot absolute right-[calc(50%-1.1rem)] top-1.5" data-level={level} aria-hidden />}
        </button>
      </nav>

      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title={t("Lainnya", "More")}>
        <ul className="group-card group-body">
          {SECONDARY_MOBILE.map(({ href, label, labelEn, Icon }) => {
            const active = pathname.startsWith(href);
            const count = href === "/alerts" ? openAlerts : 0;
            const hint =
              href === "/customers"
                ? t("Poin & riwayat kunjungan", "Loyalty points & visit history")
                : href === "/promos"
                  ? t("Diskon otomatis & kode voucher", "Auto promos & voucher codes")
                  : href === "/alerts"
                    ? openAlerts > 0
                      ? t(
                          `${openAlerts > 99 ? "99+" : openAlerts} peringatan perlu ditindak`,
                          `${openAlerts > 99 ? "99+" : openAlerts} ${openAlerts === 1 ? "alert needs" : "alerts need"} attention`
                        )
                      : alerts.data
                        ? t("Semua aman, tidak ada yang baru", "All clear, no open alerts")
                        : "…"
                    : t("Pajak, staf, kasir & menu QR", "Tax, staff, POS & QR menu");
            return (
              <li key={href}>
                <Link
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className="list-row list-row-action min-h-[60px]"
                  style={{ ["--row-inset" as string]: "3.75rem" }}
                >
                  <span
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${
                      active ? "bg-[color:var(--accent-fill)] text-[color:var(--on-accent)]" : "icon-seat"
                    }`}
                  >
                    <Icon className="h-[19px] w-[19px]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block text-[15px] leading-snug ${active ? "font-semibold" : "font-medium"}`}>
                      {isEn ? labelEn : label}
                    </span>
                    <span className="ink-faint block truncate text-xs">{hint}</span>
                  </span>
                  {count > 0 && <span className={`${level === "high" ? "pill-bad" : level === "medium" ? "pill-warn" : "pill-quiet"} tabular-nums`}>{count > 99 ? "99+" : count}</span>}
                  <IconChevronRight className="row-chevron h-4 w-4" aria-hidden />
                </Link>
              </li>
            );
          })}
        </ul>

        <div className="surface-inset mt-4 flex items-center gap-3 rounded-3xl py-2.5 pl-3 pr-2" style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}>
          {face}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-semibold leading-tight">
              {owner?.name ?? t("Pemilik", "Owner")}
            </span>
            <span className="ink-faint block truncate text-xs">
              {t("Pemilik", "Owner")}
              {bizName ? ` · ${bizName}` : ""}
            </span>
          </span>
          <ThemeToggle className="h-11 w-11" />
          <button
            onClick={logout}
            aria-label={t("Keluar", "Sign out")}
            title={t("Keluar", "Sign out")}
            className="icon-btn h-11 w-11 hover:text-[color:var(--bad)]"
          >
            <IconLogout className="h-[18px] w-[18px]" />
          </button>
        </div>
      </Sheet>
    </div>
  );
}
