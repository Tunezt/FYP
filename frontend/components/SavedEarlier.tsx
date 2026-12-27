"use client";

import { useEffect, useState } from "react";
import { EARLIER, type Earlier, LOOK_AGAIN, sayEnded, sayFailure, settle, whenAt } from "@/lib/api";
import { useLang } from "@/lib/i18n";
import { goneMarks } from "@/lib/once";

/** What a save is called when only its address is left. */
const NAMES: [RegExp, string, string][] = [
  [/^POST .*\/void$/, "Pembatalan transaksi", "Void"],
  [/^POST .*\/refund$/, "Pengembalian uang", "Refund"],
  [/^POST \/pos\/cash$/, "Catatan kas", "Cash entry"],
  [/^POST \/pos\/shift\/open$/, "Buka shift", "Opening the shift"],
  [/^POST \/pos\/shift\/close$/, "Tutup shift", "Closing the shift"],
  [/^POST .*\/reprint$/, "Cetak ulang", "Reprint"],
  [/^POST .*\/points\/adjust$/, "Perubahan poin", "Points change"],
  [/^POST .*\/customers$/, "Pelanggan baru", "New customer"],
  [/^POST \/api\/expenses$/, "Pengeluaran", "Expense"],
  [/^POST \/api\/receipts\/confirm$/, "Nota belanja", "Supplier receipt"],
  [/^POST \/api\/backdated-sales$/, "Penjualan dari nota kertas", "Sale from paper slip"],
  [/^POST \/api\/goods-receipts$/, "Barang masuk", "Goods received"],
  [/^POST \/api\/purchase-orders$/, "Pesanan ke supplier", "Purchase order"],
  [/^POST \/api\/items$/, "Barang baru", "New item"],
  [/^POST \/auth\/staff$/, "Staf baru", "New staff member"],
  [/^POST \/api\/vouchers$/, "Voucher baru", "New voucher"],
  [/^POST \/api\/promos$/, "Promo baru", "New promo"],
];
/** The screen shows these for itself, nobody waits for them, or the server does
 *  not remember them (links and printers). */
const NOT_SAID = /\/printers\/|\/pos-pairing|\/menu-link$|\/receipts\/scan$|\/print-jobs\/[^/]+\/(?!reprint)|\/alerts\/|\/receipt-choice$|\/complete-onboarding$|\/open-orders\/|\/tickets\//;

/** Asks the server what became of a save that got no answer, once its form is
 *  gone, and says so. Also says it when a second press found the first one
 *  stored, and offers to record it once more. One per screen; `area` is whose
 *  saves these are. */
export function SavedEarlier({ area }: { area: "till" | "owner" }) {
  const { t } = useLang();
  const [said, setSaid] = useState<Earlier[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    const mine = (path: string) => path.startsWith("/pos/") === (area === "till");
    let asking = false;
    const ask = async () => {
      if (asking) return;
      asking = true;
      try {
        for (const m of goneMarks()) {
          if (!mine(m.key.split(" ")[1])) continue;
          const end = await settle(m);
          if (end) sayEnded(m, end);
        }
      } catch {
        /* still no connection: asked again in a moment */
      } finally {
        asking = false;
      }
    };
    const hear = (e: Event) => {
      const news = (e as CustomEvent<Earlier>).detail;
      if (!mine(news.path)) return;
      if (news.kind !== "lost") window.dispatchEvent(new Event(LOOK_AGAIN));
      if (NOT_SAID.test(news.path)) return;
      setFailed(null);
      setDone(null);
      setSaid((all) => [...all, news].slice(-3));
    };
    window.addEventListener(EARLIER, hear);
    window.addEventListener("online", ask);
    void ask();
    const id = window.setInterval(ask, 2000);
    return () => {
      window.removeEventListener(EARLIER, hear);
      window.removeEventListener("online", ask);
      window.clearInterval(id);
    };
  }, [area]);

  const now = said.at(-1);
  if (!now) return null;
  const [, id, en] = NAMES.find(([re]) => re.test(`${now.method} ${now.path}`)) ?? [null, "Perubahan", "Change"];
  const at = whenAt(now.at);
  const words =
    now.kind === "lost"
      ? t(`${id} pukul ${at} tidak masuk. Ulangi kalau masih perlu.`, `${en} at ${at} did not go through. Repeat it if still needed.`)
      : now.kind === "stored"
        ? t(`${id} pukul ${at} ternyata sudah tersimpan.`, `${en} at ${at} was saved after all.`)
        : now.redo
          ? t(`${id} sudah tersimpan pukul ${at} dari ketukan pertama, jadi tidak dicatat lagi.`, `${en} was saved by the first tap at ${at}, so it was not recorded again.`)
          : t(`${id} sudah tersimpan pukul ${at} dari ketukan pertama.`, `${en} was saved by the first tap at ${at}.`);
  const close = () => {
    setFailed(null);
    setDone(null);
    setSaid((all) => all.filter((x) => x !== now));
  };
  async function once() {
    if (busy || !now?.redo) return;
    setBusy(true);
    setFailed(null);
    try {
      await now.redo();
      setDone(t(`${id} dicatat sekali lagi.`, `${en} recorded once more.`));
      window.dispatchEvent(new Event(LOOK_AGAIN));
    } catch (e) {
      setFailed(sayFailure(e, t("Belum tersimpan. Coba lagi.", "Not saved. Try again.")));
    } finally {
      setBusy(false);
    }
  }
  const warn = !done && (now.kind === "lost" || failed !== null);
  const look =
    area === "till"
      ? "till-notice till-pad flex flex-none flex-wrap items-center justify-between gap-x-5 !rounded-none !py-1"
      : `notice ${warn ? "notice-warn" : ""} fixed inset-x-4 top-4 z-[90] mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-x-5 !py-1.5`;
  return (
    <div
      className={look}
      style={area === "owner" ? { boxShadow: "var(--shadow-float)", ...(warn ? {} : { background: "var(--surface)", color: "var(--ink)" }) } : undefined}
      data-tone={warn ? "warn" : undefined}
      data-earlier={now.kind}
      role="status"
    >
      <span className="min-w-0 grow basis-full py-1.5 sm:basis-0">{done ?? failed ?? words}</span>
      <span className="flex shrink-0 flex-wrap items-center gap-x-5">
        {now.redo && !done && (
          <button type="button" onClick={once} disabled={busy} className="min-h-11 font-semibold underline underline-offset-4">
            {busy ? t("Mencatat…", "Recording…") : t("Catat sekali lagi", "Record once more")}
          </button>
        )}
        <button type="button" onClick={close} disabled={busy} className="min-h-11 font-semibold">
          {t("Tutup", "Close")}
        </button>
      </span>
    </div>
  );
}
