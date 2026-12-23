"use client";

/** M15-T12 — what the owner sees when somebody is being throttled.
 *
 * The guard is an escalating cooldown rather than a lock precisely so the till
 * keeps trading, but a cashier who has genuinely forgotten their PIN at the
 * start of a rush cannot wait fifteen minutes either. The owner is the only
 * person who can tell "forgot their PIN" from "trying everyone else's", so the
 * owner gets the list and the override.
 *
 * Only subjects still inside the counting window appear. Everything else is
 * history, and the history — every single failed attempt, whether or not it
 * ever reached a threshold — is in `request_logs`.
 */

import { useEffect, useState } from "react";
import { useOwnerData, useOwnerMutation } from "@/lib/hooks";
import { timeLabel } from "@/lib/dates";
import { useLang, type Lang } from "@/lib/i18n";
import type { PinLockoutRow } from "@/lib/types";
import { HelpTip } from "@/components/HelpTip";
import { Plate, Skeleton } from "@/components/ui";
import { SaveError, usePressSave } from "@/components/SaveError";

const SCOPE_LABEL_ID: Record<string, string> = {
  owner_login: "PIN pemilik",
  pos_login: "PIN kasir",
  pos_device: "Perangkat kasir",
  manager_pin: "PIN manajer",
};
const SCOPE_LABEL_EN: Record<string, string> = {
  owner_login: "Owner PIN",
  pos_login: "Cashier PIN",
  pos_device: "POS device",
  manager_pin: "Manager PIN",
};

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function waitLabel(until: string, now: number, lang: Lang): string {
  const seconds = Math.max(0, Math.ceil((new Date(until).getTime() - now) / 1000));
  if (seconds === 0) return lang === "en" ? "done" : "selesai";
  if (seconds < 60) return lang === "en" ? `${seconds}s left` : `${seconds} detik lagi`;
  const mins = Math.ceil(seconds / 60);
  return lang === "en" ? `${mins} min left` : `${mins} menit lagi`;
}

export function PinLockouts({ tz }: { tz?: string }) {
  const { lang, isEn, t } = useLang();
  const scopeLabel = isEn ? SCOPE_LABEL_EN : SCOPE_LABEL_ID;
  const lockouts = useOwnerData<PinLockoutRow[]>("/api/pin-lockouts");
  const mutate = useOwnerMutation();
  const { busy: clearing, press, errorOf } = usePressSave();
  const rows = lockouts.data ?? [];
  const now = useNow(rows.some((r) => r.locked_now));

  const clear = (id: string) =>
    press(
      id,
      async () => {
        await mutate(`/api/pin-lockouts/${id}`, undefined, "DELETE");
        lockouts.reload();
      },
      t("Gagal membuka blokir. Coba lagi.", "Could not unblock. Try again.")
    );

  if (!lockouts.loading && rows.length === 0) return null;

  return (
    <section>
      <h2 className="mb-3 flex items-center gap-2 section-title">
        {t("Percobaan PIN", "PIN attempts")}
        <HelpTip title={t("Kenapa ada daftar ini", "Why this list exists")}>
          {t(
            "Kalau PIN salah berkali-kali, kasir diminta menunggu sebentar sebelum boleh mencoba lagi — 30 detik, lalu 2 menit, lalu 15 menit. Ini supaya PIN 4 angka tidak bisa ditebak satu per satu oleh orang yang memegang tablet seharian. Kasir tetap bisa jualan; yang ditahan cuma percobaan PIN-nya. Kalau memang cuma lupa, buka blokirnya di sini. Kalau yang muncul adalah PIN manajer atau nama yang tidak kamu duga, tanyakan hari itu juga.",
            "Repeated wrong PINs trigger a short cooldown — 30 seconds, then 2 minutes, then 15 minutes — so a 4-digit PIN cannot be guessed on the counter tablet. Staff can still sell; only PIN retries pause. If someone simply forgot, unblock them here. If you see unexpected manager PIN attempts, check in right away."
          )}
        </HelpTip>
      </h2>
      {lockouts.loading && !lockouts.data ? (
        <Skeleton className="h-20" />
      ) : (
        <Plate className="px-5 py-4">
          <ul className="space-y-3">
            {rows.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold">
                    {row.who}
                    <span className="ink-faint font-normal"> · {scopeLabel[row.scope] ?? row.scope}</span>
                  </p>
                  <p className="ink-faint text-xs">
                    {row.failures}× {t("salah", "failed")} · {t("terakhir", "last")}{" "}
                    {timeLabel(new Date(row.last_failed_at), tz, lang)}
                    {row.locked_now && row.locked_until
                      ? ` · ${t("tunggu", "wait")} ${waitLabel(row.locked_until, now, lang)}`
                      : ` · ${t("belum ditahan", "not locked")}`}
                  </p>
                </div>
                <button
                  onClick={() => clear(row.id)}
                  disabled={clearing === row.id}
                  className="btn-quiet shrink-0 px-3 py-1.5 text-xs"
                >
                  {clearing === row.id ? "…" : t("Buka blokir", "Unblock")}
                </button>
                <SaveError text={errorOf(row.id)} row />
              </li>
            ))}
          </ul>
        </Plate>
      )}
    </section>
  );
}
