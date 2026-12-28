"use client";

/** The question before an expense is cancelled: what, how much, and what does
 *  not come back with it. Nothing is deleted; the list keeps the old line and
 *  shows the cancellation under it. */

import Link from "next/link";
import { useEffect, useState } from "react";
import { already, ApiError } from "@/lib/api";
import { useOwnerMutation } from "@/lib/hooks";
import { dayLabel, timeLabel } from "@/lib/dates";
import { formatRupiah } from "@/lib/format";
import { useLang } from "@/lib/i18n";
import type { ExpenseRow } from "@/lib/types";
import { expenseCategoryLabel } from "@/components/ExpenseSheets";
import { SaveError, useSaveErrorText } from "@/components/SaveError";
import { Sheet } from "@/components/ui";

export function CancelExpenseSheet({
  expense,
  tz,
  dayStart,
  onClose,
  onCancelled,
}: {
  expense: ExpenseRow | null;
  tz?: string;
  dayStart: number;
  onClose: () => void;
  onCancelled: (message: string) => void;
}) {
  const { lang, t } = useLang();
  const mutate = useOwnerMutation();
  const errorText = useSaveErrorText();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false); // cancelled on another screen meanwhile

  useEffect(() => {
    if (!expense) return;
    setGone(false);
    setReason("");
    setError(null);
  }, [expense]);

  const kind = expense ? expenseCategoryLabel(expense.category, lang) : "";
  const name = expense?.description || kind;
  const money = formatRupiah(expense?.amount ?? 0, lang);
  const at = expense ? new Date(expense.occurred_at) : new Date();
  const goods = expense?.goods ?? [];
  const some = goods.slice(0, 3).join(", ") + (goods.length > 3 ? t(` dan ${goods.length - 3} lainnya`, ` and ${goods.length - 3} more`) : "");
  const drawer = expense?.drawer;

  async function submit() {
    if (busy || !expense) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await mutate(`/api/expenses/${expense.id}/cancel`, { reason: reason.trim() || null });
      // Stored by an earlier press: SavedEarlier says that, with the time.
      onCancelled(already(saved) ? "" : t(`${name}, ${money}, dibatalkan`, `${name}, ${money}, cancelled`));
    } catch (e) {
      setError(errorText(e, t("Belum dibatalkan. Coba lagi.", "Not cancelled yet. Try again.")));
      if (e instanceof ApiError && e.status === 409) setGone(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      open={expense !== null}
      dirty={!busy && !gone && reason.trim() !== ""}
      onClose={() => !busy && (gone ? onCancelled("") : onClose())}
      title={t("Batalkan pengeluaran ini?", "Cancel this expense?")}
      footer={
        <div>
          <SaveError text={error} className="mb-3" />
          <div className="flex flex-col gap-2 sm:flex-row-reverse">
            {!gone && (
              <button onClick={submit} disabled={busy} className="btn-danger flex-1 py-3">
                {busy ? t("Membatalkan…", "Cancelling…") : t(`Batalkan ${money}`, `Cancel ${money}`)}
              </button>
            )}
            <button onClick={() => (gone ? onCancelled("") : onClose())} disabled={busy} className="btn-quiet flex-1 px-4 py-3">
              {gone ? t("Tutup", "Close") : t("Tidak jadi", "Keep it")}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4 pb-1">
        <div className="surface-inset flex items-start justify-between gap-3 rounded-xl px-3.5 py-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold [overflow-wrap:anywhere]">{name}</p>
            <p className="ink-soft text-xs">
              {expense?.description ? `${kind} · ` : ""}
              {dayLabel(at, tz, dayStart, new Date(), lang)} {timeLabel(at, tz, lang)}
            </p>
          </div>
          <p className="shrink-0 text-sm font-semibold tabular-nums">{money}</p>
        </div>

        <p className="ink-soft text-sm leading-relaxed">
          {t(
            "Uangnya tidak dihitung lagi di hari itu, di bulan itu, dan di untung rugi. Catatannya tetap kelihatan, bertanda dibatalkan. ",
            "It no longer counts for that day, that month, or your profit. The line stays visible, marked as cancelled. "
          )}
          {drawer
            ? t("Uang ini dicatat kasir sebagai keluar dari laci.", "The cashier recorded this money as taken from the drawer.")
            : t("Sesudah ini, catat lagi dengan jumlah yang benar.", "After this, record it again with the right amount.")}
        </p>

        {drawer && (
          <p className="ink-soft text-sm leading-relaxed">
            {drawer.open
              ? t(
                  `Laci ${drawer.cashier} masih buka, jadi uangnya dihitung ada di laci lagi. Kalau memang ada uang yang keluar, minta ${drawer.cashier} mencatat jumlah yang benar di layar kasir.`,
                  `${drawer.cashier}'s drawer is still open, so the money counts as in the drawer again. If some money did leave it, ask ${drawer.cashier} to record the right amount at the till.`
                )
              : t(
                  `Laci ${drawer.cashier} sudah ditutup dan uangnya sudah dihitung. Hitungan dan selisihnya tetap seperti waktu ditutup. Kalau memang ada pengeluaran, catat lagi di sini dengan jumlah yang benar.`,
                  `${drawer.cashier}'s drawer is already closed and counted. The count and the difference stay as they were. If something was really spent, record it here again with the right amount.`
                )}
          </p>
        )}

        {goods.length > 0 && (
          <p className="ink-soft text-sm leading-relaxed">
            {t(
              `Hanya uangnya yang dibatalkan. Stok dari nota ini (${some}) tetap seperti sekarang. Kalau stoknya juga salah, betulkan di halaman `,
              `Only the money is cancelled. The stock from this receipt (${some}) stays as it is now. If the stock is wrong too, correct it under `
            )}
            <Link href="/inventory" className="font-semibold text-[color:var(--accent)] hover:underline">
              {t("Stok", "Inventory")}
            </Link>
            .
          </p>
        )}

        <label className="block">
          <span className="ink-soft mb-1.5 block text-[13px] font-medium">{t("Alasan (opsional)", "Reason (optional)")}</span>
          <input
            className="field"
            value={reason}
            onChange={(e) => setReason(e.target.value.slice(0, 120))}
            placeholder={t("cth. salah ketik jumlah", "e.g. wrong amount typed")}
          />
        </label>
      </div>
    </Sheet>
  );
}
