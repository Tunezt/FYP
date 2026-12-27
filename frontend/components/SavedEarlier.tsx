"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { askEnd, EARLIER, getOwnerToken, getPosToken, LOOK_AGAIN, sayFailure, whenAt } from "@/lib/api";
import { useLang } from "@/lib/i18n";
import { goneMarks, look, type News, news, personOf, told } from "@/lib/once";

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

/** The form that lies on top of the page, if any. */
function topForm(): Element | null {
  const layer = (d: Element) => Number(getComputedStyle(d.closest(".till-scrim, .sheet-scrim") ?? d).zIndex) || 0;
  return [...document.querySelectorAll(':is(.sheet-panel, .till-drawer, .till-full)[role="dialog"]')]
    .filter((d) => d.getClientRects().length > 0 && !d.closest("[inert]"))
    .reduce<Element | null>((top, d) => (top && layer(top) > layer(d) ? top : d), null);
}

/** Asks the server what became of a save that got no answer, once its form is
 *  gone, and says so. Also says it when a second press found the first one
 *  stored, and offers to record it once more. While a form is open the message
 *  stands inside it, above its title. One per screen; `area` is whose saves
 *  these are. What is known, and what is still to be told, is in lib/once.ts. */
export function SavedEarlier({ area }: { area: "till" | "owner" }) {
  const { t } = useLang();
  const [now, setNow] = useState<News | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ key: string; at: string; words: string } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [form, setForm] = useState<Element | null>(null);

  useEffect(() => {
    const me = () => personOf((area === "till" ? getPosToken() : getOwnerToken()) ?? "");
    const show = () => {
      const all = news(me());
      all.filter((n) => NOT_SAID.test(n.key)).forEach((n) => told(n.ref));
      const last = all.filter((n) => !NOT_SAID.test(n.key)).at(-1) ?? null;
      setNow((was) => (was?.ref === last?.ref && was?.kind === last?.kind ? was : last));
    };
    let asking = false;
    const ask = async () => {
      if (asking) return;
      asking = true;
      try {
        for (const m of goneMarks(undefined, { who: me() })) await look(m, askEnd);
      } catch {
        /* still no connection: asked again in a moment */
      } finally {
        asking = false;
        show();
      }
    };
    window.addEventListener(EARLIER, show);
    window.addEventListener("online", ask);
    void ask();
    const id = window.setInterval(ask, 2000);
    return () => {
      window.removeEventListener(EARLIER, show);
      window.removeEventListener("online", ask);
      window.clearInterval(id);
    };
  }, [area]);

  const visible = done !== null || now !== null;
  useLayoutEffect(() => {
    if (!visible) return;
    const place = () => setForm(topForm());
    place();
    const seen = new MutationObserver(place);
    seen.observe(document.body, { childList: true, subtree: true, attributeFilter: ["inert"] });
    return () => seen.disconnect();
  }, [visible]);

  if (!visible) return null;
  const said = failed && failed.key === now?.key && failed.at === now.at ? failed.words : null;
  let words = done;
  if (!words && now) {
    const [, id, en] = NAMES.find(([re]) => re.test(now.key)) ?? [null, "Perubahan", "Change"];
    const at = whenAt(now.at);
    words =
      now.kind === "lost"
        ? t(`${id} pukul ${at} tidak masuk. Ulangi kalau masih perlu.`, `${en} at ${at} did not go through. Repeat it if still needed.`)
        : now.kind === "unsure"
          ? t(`${id} pukul ${at} belum pasti tersimpan. Cek dulu daftarnya, lalu ulangi kalau belum ada.`, `${en} at ${at} may not have been saved. Check the list first, then repeat it if it is not there.`)
          : now.kind === "stored"
            ? t(`${id} pukul ${at} ternyata sudah tersimpan.`, `${en} at ${at} was saved after all.`)
            : now.run
              ? t(`${id} sudah tersimpan pukul ${at} dari ketukan pertama, jadi tidak dicatat lagi.`, `${en} was saved by the first tap at ${at}, so it was not recorded again.`)
              : t(`${id} sudah tersimpan pukul ${at} dari ketukan pertama.`, `${en} was saved by the first tap at ${at}.`);
  }
  const close = () => {
    setFailed(null);
    if (done !== null) return setDone(null);
    if (now) told(now.ref);
    window.dispatchEvent(new Event(EARLIER));
  };
  async function once() {
    if (busy || !now?.run) return;
    const [, id, en] = NAMES.find(([re]) => re.test(now.key)) ?? [null, "Perubahan", "Change"];
    setBusy(true);
    setFailed(null);
    try {
      await now.run(now.ref);
      setDone(t(`${id} dicatat sekali lagi.`, `${en} recorded once more.`));
      window.dispatchEvent(new Event(LOOK_AGAIN));
    } catch (e) {
      setFailed({ key: now.key, at: now.at, words: sayFailure(e, t("Belum tersimpan. Coba lagi.", "Not saved. Try again.")) });
    } finally {
      setBusy(false);
    }
  }
  const warn = done === null && (now?.kind === "lost" || now?.kind === "unsure" || said !== null);
  const line = "flex flex-none flex-wrap items-center justify-between gap-x-5 print:hidden";
  const style =
    area === "till"
      ? `till-notice till-pad ${line} !rounded-none !py-1`
      : `notice ${warn ? "notice-warn" : ""} ${line} !py-1.5 ${form ? "mx-4 mt-5" : "fixed inset-x-4 top-4 z-[90] mx-auto max-w-2xl"}`;
  const bar = (
    <div
      className={style}
      style={{
        ...(form ? { order: -1 } : area === "owner" ? { boxShadow: "var(--shadow-float)" } : {}),
        ...(area === "owner" && !warn ? { background: form ? "var(--fill)" : "var(--surface)", color: "var(--ink)" } : {}),
      }}
      data-tone={warn ? "warn" : undefined}
      data-earlier={done !== null ? "again" : now?.kind}
      role="status"
    >
      <span className="min-w-0 grow basis-full py-1.5 sm:basis-0">{said ?? words}</span>
      <span className="flex shrink-0 flex-wrap items-center gap-x-5">
        {done === null && now?.run && (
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
  return form ? createPortal(bar, form) : bar;
}
