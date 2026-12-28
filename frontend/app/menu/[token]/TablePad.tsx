"use client";

import { useEffect, useState } from "react";
import { useLang } from "@/lib/i18n";
import { GuestSheet } from "./GuestSheet";
import { IconErase } from "./menuIcons";

/** The table number, on keys big enough for one thumb. Tables that go by a
 *  name ("Teras 3", "VIP") are typed instead. */
export function TablePad({
  open,
  value,
  onDone,
  onClose,
}: {
  open: boolean;
  value: string;
  onDone: (table: string) => void;
  onClose: () => void;
}) {
  const { t } = useLang();
  const [draft, setDraft] = useState(value);
  const [typing, setTyping] = useState(false);
  const [wasOpen, setWasOpen] = useState(false);
  const [fresh, setFresh] = useState(true);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setDraft(value);
      setTyping(value !== "" && !/^\d{1,3}$/.test(value));
      setFresh(true);
    }
  }

  // The first key replaces the number already there; the next ones add to it.
  function press(digit: string) {
    setDraft((cur) => {
      const base = fresh ? "" : cur;
      return base === "" && digit === "0" ? "" : (base + digit).slice(0, 3);
    });
    setFresh(false);
  }
  function erase() {
    setDraft((cur) => cur.slice(0, -1));
    setFresh(false);
  }

  useEffect(() => {
    if (!open || typing) return;
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") erase();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const ready = draft.trim() !== "";

  return (
    <GuestSheet
      open={open}
      onClose={onClose}
      title={t("Nomor meja", "Table number")}
      zIndexClass="z-[60]"
      footer={
        <button
          type="button"
          disabled={!ready}
          onClick={() => onDone(draft.trim())}
          className="gm-cta gm-press"
        >
          {t("Selesai", "Done")}
        </button>
      }
    >
      <div className="flex flex-1 flex-col px-5 pb-6">
        {typing ? (
          <div className="flex flex-1 flex-col justify-start pt-6">
            <input
              value={draft}
              autoFocus
              onChange={(e) => setDraft(e.target.value.slice(0, 20))}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault(); // closing hands the focus to the button behind, and this Enter would press it
                if (ready) onDone(draft.trim());
              }}
              enterKeyHint="done"
              autoComplete="off"
              className="gm-field"
              placeholder={t("mis. Teras 3", "e.g. Terrace 3")}
              aria-label={t("Nama meja", "Table name")}
            />
          </div>
        ) : (
          <>
            <div className="flex flex-1 items-end justify-center pb-8 pt-4">
              <p className="gm-plate" aria-live="polite">
                {draft ? (
                  <span key={draft} className="gm-tick">
                    {draft}
                  </span>
                ) : (
                  <span className="h-1 w-8 rounded-full bg-[#96989e]" aria-label={t("Belum diisi", "Empty")} />
                )}
              </p>
            </div>
            <div className="gm-keys">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
                <button key={d} type="button" className="gm-key" onClick={() => press(d)}>
                  {d}
                </button>
              ))}
              <span />
              <button type="button" className="gm-key" onClick={() => press("0")}>
                0
              </button>
              <button
                type="button"
                className="gm-key"
                data-bare="true"
                onClick={erase}
                aria-label={t("Hapus angka", "Delete digit")}
              >
                <IconErase className="h-7 w-7" />
              </button>
            </div>
          </>
        )}
        <button
          type="button"
          onClick={() => {
            setTyping((v) => !v);
            setDraft("");
          }}
          className="gm-link mx-auto mt-2"
        >
          {typing ? t("Pakai angka", "Use numbers") : t("Mejanya pakai nama?", "Table has a name?")}
        </button>
      </div>
    </GuestSheet>
  );
}
