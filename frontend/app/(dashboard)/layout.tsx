"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { getOwnerToken, OWNER_TOKEN_KEY } from "@/lib/api";
import { disableDemo, isDemo } from "@/lib/demo";
import { useOwnerData } from "@/lib/hooks";
import { initials } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import type { AlertRow, Business, StaffMember } from "@/lib/types";
import { IconBell, IconBox, IconChart, IconChevronRight, IconGear, IconHome, IconLogout, IconMore, IconSpark, IconUsers, IconWallet } from "@/components/icons";
import { SettingsSubnav } from "@/components/SettingsSubnav";
import { ThemeToggle } from "@/components/ThemeToggle";
import { BrandMark, Sheet } from "@/components/ui";
import { Monogram } from "@/components/Wordmark";
import { GlassLight, SlideIndicator, travel, travelArrived } from "@/components/motion";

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

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const { isEn, syncLang, t } = useLang();
  const pathname = usePathname();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [demo, setDemo] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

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

  const staff = useOwnerData<StaffMember[]>(ready ? "/auth/staff" : null);
  const owner = (staff.data ?? []).find((s) => s.role === "owner");
  const alerts = useOwnerData<AlertRow[]>(ready ? "/api/alerts?limit=100" : null);
  const reloadAlerts = alerts.reload;
  useEffect(() => reloadAlerts(), [pathname, reloadAlerts]);
  const openAlerts = (alerts.data ?? []).filter((a) => !a.is_acknowledged).length;

  if (!ready) return null;

  function logout() {
    disableDemo();
    localStorage.removeItem(OWNER_TOKEN_KEY);
    travel(() => router.replace("/login"));
  }

  const secondaryActive = SECONDARY_MOBILE.some(({ href }) => pathname.startsWith(href));
  const bizLoaded = !!business.data;
  const bizName = business.data?.name ?? "";
  const isCustomBiz = !bizLoaded || (bizName.trim().toLowerCase() !== "poernama" && business.data?.receipt_logo !== true);

  const navLink = ({ href, label, labelEn, Icon }: (typeof NAV_DAILY)[number]) => {
    const shown = isEn ? labelEn : label;
    const active = pathname.startsWith(href);
    const count = href === "/alerts" && openAlerts > 0 ? openAlerts : 0;
    return (
      <Link
        key={href}
        href={href}
        aria-current={active ? "page" : undefined}
        data-slide-active={active}
        title={shown}
        className="nav-item max-xl:w-11 max-xl:justify-center max-xl:px-0"
      >
        <Icon className="nav-icon h-[19px] w-[19px] shrink-0" />
        <span className="max-xl:sr-only">{shown}</span>
        {count > 0 && (
          <>
            <span className="nav-count max-xl:hidden" aria-label={t(`${count} belum dibaca`, `${count} unread`)}>
              {count > 99 ? "99+" : count}
            </span>
            <span className="glow-dot absolute right-2 top-2 xl:hidden" aria-hidden />
          </>
        )}
      </Link>
    );
  };

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-[1800px]">
      <GlassLight />
      <aside className="shell-aside sticky top-0 hidden h-screen w-[84px] shrink-0 py-4 pl-4 md:block xl:w-[276px] xl:py-5 xl:pl-5">
        <div className="shell-panel flex h-full flex-col rounded-[1.75rem] px-2.5 pb-2.5 pt-3 xl:px-3 xl:pb-3">
          <Link
            href="/overview"
            aria-label={bizName ? t(`${bizName} — ke Ringkasan`, `${bizName} — go to Overview`) : t("Ringkasan", "Overview")}
            className="flex items-center justify-center rounded-2xl px-1 pb-5 pt-5 xl:px-4 xl:pb-7 xl:pt-8"
          >
            {bizLoaded ? (
              <>
                <BrandMark
                  size="sm"
                  lit
                  name={business.data?.name}
                  showWordmark={business.data?.receipt_logo}
                  className={`travel-sign hidden xl:block ${isCustomBiz ? "" : "translate-x-[2px]"}`}
                />
                {isCustomBiz ? (
                  <span className="display-voice travel-sign text-lg font-semibold tracking-[-0.02em] xl:hidden">
                    {initials(bizName)}
                  </span>
                ) : (
                  <Monogram className="wordmark-lit travel-sign w-[30px] xl:hidden" />
                )}
              </>
            ) : business.loading ? (
              <>
                <span className="hidden h-7 w-32 animate-pulse rounded-xl bg-white/10 xl:inline-block" aria-hidden />
                <span className="inline-block h-7 w-7 animate-pulse rounded-lg bg-white/10 xl:hidden" aria-hidden />
              </>
            ) : (
              <>
                <BrandMark
                  size="sm"
                  lit
                  showWordmark={!isEn}
                  name={isEn ? "Cafe Hub" : "Poernama"}
                  className="travel-sign hidden xl:block"
                />
                <Monogram className="wordmark-lit travel-sign w-[30px] xl:hidden" />
              </>
            )}
          </Link>

          <div className="shell-divider mx-3 mb-3 h-px" aria-hidden />

          <div className="flex min-h-0 flex-1 flex-col">
            <nav
              className={`has-slide flex flex-col gap-1 max-xl:items-center ${
                pathname.startsWith("/settings") ? "shrink-0" : "shell-scroll -mx-1 min-h-0 flex-1 overflow-y-auto px-1"
              }`}
              data-tour="nav"
              aria-label={t("Menu utama", "Main menu")}
            >
              <SlideIndicator className="nav-pill" watch={pathname} />
              {NAV_DAILY.map(navLink)}
              <div className="shell-divider mx-3 my-2 h-px self-stretch" aria-hidden />
              {NAV_MANAGE.map(navLink)}
            </nav>
            {pathname.startsWith("/settings") && <SettingsSubnav />}
          </div>

          <div className="shell-well mt-auto flex items-center gap-2.5 rounded-[1.25rem] py-2.5 pl-2.5 pr-1.5 max-xl:flex-col max-xl:gap-1 max-xl:px-0 max-xl:py-2">
            {owner ? (
              <>
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
                  style={{ background: "var(--shell-ink)", color: "var(--shell-bg)" }}
                  title={owner.name}
                >
                  {initials(owner.name)}
                </span>
                <span className="min-w-0 flex-1 max-xl:hidden">
                  <span className="block truncate text-sm font-semibold leading-tight">{owner.name}</span>
                  <span className="ink-faint block text-xs">{t("Pemilik", "Owner")}</span>
                </span>
              </>
            ) : staff.loading ? (
              <>
                <span className="h-9 w-9 shrink-0 animate-pulse rounded-full bg-white/15" aria-hidden />
                <span className="min-w-0 flex-1 space-y-1.5 max-xl:hidden" aria-hidden>
                  <span className="block h-3.5 w-20 animate-pulse rounded bg-white/15" />
                  <span className="block h-2.5 w-12 animate-pulse rounded bg-white/10" />
                </span>
              </>
            ) : (
              <>
                <span
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-[color:var(--shell-ink)]"
                  title={t("Akun pemilik", "Owner account")}
                >
                  <IconUsers className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1 max-xl:hidden">
                  <span className="block truncate text-sm font-medium leading-tight">
                    {t("Akun pemilik", "Owner account")}
                  </span>
                </span>
              </>
            )}
            <ThemeToggle />
            <button
              onClick={logout}
              title={t("Keluar", "Sign out")}
              aria-label={t("Keluar", "Sign out")}
              className="icon-btn"
            >
              <IconLogout className="h-[18px] w-[18px]" />
            </button>
          </div>
        </div>
      </aside>

      <main className="min-w-0 flex-1 px-4 pb-32 pt-3 md:px-6 md:pb-12 md:pt-6 xl:px-9 xl:pt-8 2xl:px-12">
        <div className="mb-4 flex items-center justify-between md:hidden">
          <Link
            href="/overview"
            aria-label={bizName ? t(`${bizName} — ke Ringkasan`, `${bizName} — go to Overview`) : t("Ringkasan", "Overview")}
            className="rounded-lg py-1.5"
          >
            {bizLoaded ? (
              <BrandMark
                size="sm"
                name={business.data?.name}
                showWordmark={business.data?.receipt_logo}
                className={isCustomBiz ? "travel-sign" : "travel-sign !w-[124px]"}
              />
            ) : business.loading ? (
              <span className="skeleton inline-block h-6 w-28 rounded-lg" aria-hidden />
            ) : (
              <BrandMark
                size="sm"
                showWordmark={!isEn}
                name={isEn ? "Cafe Hub" : "Poernama"}
                className={isEn ? "travel-sign" : "travel-sign !w-[124px]"}
              />
            )}
          </Link>
          <ThemeToggle className="h-10 w-10" />
        </div>
        {demo && (
          <div
            className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-full px-5 py-2.5 text-[13px] max-sm:rounded-2xl"
            style={{ background: "var(--warn-bg)", color: "var(--warn)" }}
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
        {children}
      </main>

      <nav
        className="float-bar has-slide !fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 grid grid-cols-5 gap-0.5 rounded-[1.5rem] px-1.5 py-1.5 md:hidden"
        aria-label={t("Menu utama", "Main menu")}
      >
        <SlideIndicator className="tab-pill" watch={`${pathname}:${secondaryActive}`} />
        {PRIMARY_MOBILE.map(({ href, label, labelEn, Icon }) => {
          const active = pathname.startsWith(href);
          return (
            <Link
              key={href}
              href={href}
              aria-current={active ? "page" : undefined}
              data-slide-active={active}
              className="tab-item"
            >
              <Icon className="h-[22px] w-[22px]" />
              {isEn ? labelEn : label}
            </Link>
          );
        })}
        <button
          type="button"
          onClick={() => setMoreOpen(true)}
          aria-haspopup="dialog"
          data-active={secondaryActive}
          data-slide-active={secondaryActive}
          className="tab-item"
        >
          <IconMore className="h-[22px] w-[22px]" />
          {t("Lainnya", "More")}
          {openAlerts > 0 && <span className="glow-dot absolute right-[calc(50%-1.1rem)] top-1.5" aria-hidden />}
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
                          `${openAlerts} peringatan perlu ditindak`,
                          `${openAlerts} ${openAlerts === 1 ? "alert needs" : "alerts need"} attention`
                        )
                      : t("Semua aman, tidak ada yang baru", "All clear, no open alerts")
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
                      active ? "bg-[color:var(--accent-fill)] text-[color:var(--on-accent)]" : "surface-inset ink-soft"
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
                  {count > 0 && <span className="glow-pill">{count > 99 ? "99+" : count}</span>}
                  <IconChevronRight className="row-chevron h-4 w-4" aria-hidden />
                </Link>
              </li>
            );
          })}
        </ul>

        <div className="surface-inset mt-4 flex items-center gap-3 rounded-3xl py-2.5 pl-3 pr-2" style={{ boxShadow: "inset 0 0 0 1px var(--hairline)" }}>
          <span
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-[color:var(--on-accent)]"
            style={{ background: "var(--accent-fill)" }}
          >
            {owner ? initials(owner.name) : "…"}
          </span>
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
