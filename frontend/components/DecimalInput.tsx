"use client";

import { useId, useLayoutEffect, useReducer, useRef, useState } from "react";
import {
  DECIMAL_PLACES,
  editDecimal,
  isDoubtful,
  isUnclear,
  readDecimal,
  settleDecimal,
  showDecimal,
  twoReadings,
  type DecimalKind,
} from "@/lib/decimal";
import { useLang } from "@/lib/i18n";

/** Says, under the box, why a number was not taken, and how "1.500" is read. For a box that shares its
 *  row with others: give the box `note={false}` and put this under the row. */
export function DecimalNote({
  value,
  kind = "quantity",
  places = DECIMAL_PLACES[kind],
  unit = "",
  was,
  id,
  className = "",
}: {
  value: string;
  kind?: DecimalKind;
  places?: number;
  /** What is counted, when known: "1,5 pcs" makes no sense, "1,5 kg" does. */
  unit?: string;
  /** What the box held when the form opened: that is not doubted. */
  was?: string;
  id?: string;
  className?: string;
}) {
  const { lang, isEn, t } = useLang();
  const two = kind === "quantity" && value !== was ? twoReadings(value) : null;
  if (two) {
    const held = isDoubtful(value, unit, was);
    const read = showDecimal(two.read, kind, lang);
    return (
      <span
        id={id}
        role={held ? "alert" : "status"}
        className={`mt-1.5 block text-[13px] leading-snug ${held ? "text-[color:var(--bad)]" : "ink-soft"} ${className}`}
      >
        {t(
          `Terbaca ${[read, unit.trim()].join(" ").trim()}. Maksudnya ribuan? Ketik ${two.thousands}.`,
          `Read as ${[read, unit.trim()].join(" ").trim()}. Did you mean thousands? Type ${two.thousands}.`
        )}
        {held && twoReadings(two.read) === null && t(` Kalau memang ${read}, ketik ${read}.`, ` If it really is ${read}, type ${read}.`)}
      </span>
    );
  }
  if (!isUnclear(value)) return null;
  const { trouble } = readDecimal(value.slice(1), kind, lang, places);
  const sample = kind === "price" ? (isEn ? "145,666.67" : "145.666,67") : isEn ? "9.5" : "9,5";
  return (
    <span id={id} role="alert" className={`mt-1.5 block text-[13px] leading-snug text-[color:var(--bad)] ${className}`}>
      {trouble === "places"
        ? t(`Paling banyak ${places} angka di belakang koma.`, `At most ${places} digits after the decimal point.`)
        : trouble === "size"
          ? t("Angkanya terlalu besar.", "This number is too large.")
          : t(`Angkanya kurang jelas. Tulis seperti ${sample}.`, `This number is unclear. Write it like ${sample}.`)}
    </span>
  );
}

/** A number that may carry a decimal part (see lib/decimal). `value` and
 *  `onValue` carry plain text with a dot, "9.5"; the box shows "9,5" in
 *  Indonesian and "9.5" in English, whatever language the browser speaks. */
export function DecimalInput({
  value,
  onValue,
  kind = "quantity",
  places = DECIMAL_PLACES[kind],
  note = true,
  told = false,
  unit = "",
  was,
  className = "",
  ...rest
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "inputMode" | "type"> & {
  value: string;
  onValue: (value: string) => void;
  kind?: DecimalKind;
  places?: number;
  note?: boolean;
  /** The save button was pressed: say what is wrong even mid-typing. */
  told?: boolean;
  /** See DecimalNote. */
  unit?: string;
  was?: string;
}) {
  const { lang } = useLang();
  const noteId = useId();
  const ref = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  const pasted = useRef<string | null>(null);
  const [typing, setTyping] = useState(false);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const shown = showDecimal(value, kind, lang);
  // "25." on the way to "25.000" is not a mistake yet.
  const wrong = (isUnclear(value) && (!typing || told)) || (kind === "quantity" && isDoubtful(value, unit, was));
  const doubted = kind === "quantity" && value !== was && twoReadings(value) !== null;

  useLayoutEffect(() => {
    const el = ref.current;
    const at = caret.current;
    caret.current = null;
    if (el && at !== null && document.activeElement === el) el.setSelectionRange(at, at);
  });

  return (
    <>
      <input
        {...rest}
        ref={ref}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        className={`tabular-nums ${className}`}
        value={shown}
        aria-invalid={wrong || rest["aria-invalid"] ? true : undefined}
        aria-describedby={(wrong || doubted) && note ? noteId : rest["aria-describedby"]}
        onPaste={(e) => {
          pasted.current = e.clipboardData.getData("text");
          rest.onPaste?.(e);
        }}
        onDrop={(e) => {
          pasted.current = e.dataTransfer.getData("text");
          rest.onDrop?.(e);
        }}
        onKeyDown={(e) => {
          pasted.current = null;
          // A thousands mark is not a character of its own: step over it.
          const el = e.currentTarget;
          const at = el.selectionStart ?? 0;
          if (kind === "price" && !isUnclear(value) && el.selectionEnd === at) {
            const mark = lang === "en" ? "," : ".";
            if (e.key === "Backspace" && at > 0 && shown[at - 1] === mark) el.setSelectionRange(at - 1, at - 1);
            if (e.key === "Delete" && shown[at] === mark) el.setSelectionRange(at + 1, at + 1);
          }
          rest.onKeyDown?.(e);
        }}
        onChange={(e) => {
          const raw = e.target.value;
          const at = e.target.selectionStart ?? raw.length;
          const how = (e.nativeEvent as InputEvent).inputType;
          const grown = Math.max(0, raw.length - shown.length);
          let from = 0;
          while (from < at - grown && raw[from] === shown[from]) from++;
          // Filled in by the browser or brought back by undo: read all of it.
          const added = pasted.current ?? (!how || how.startsWith("history") ? raw : raw.slice(from, at));
          pasted.current = null;

          const next = editDecimal(value, raw, added, kind, lang, places);
          if (next === null) {
            caret.current = Math.max(0, at - added.length);
          } else {
            const after = showDecimal(next, kind, lang);
            caret.current = isUnclear(next) ? at : caretAfter(raw, at, after, kind, lang === "en" ? "," : ".");
            setTyping(isUnclear(next) && added.length <= 1 && (typing || !isUnclear(value)));
            if (next !== value) onValue(next);
          }
          redraw();
        }}
        onBlur={(e) => {
          setTyping(false);
          const settled = settleDecimal(value);
          if (settled !== value) onValue(settled);
          rest.onBlur?.(e);
        }}
      />
      {note && (wrong || doubted) && <DecimalNote id={noteId} value={value} kind={kind} places={places} unit={unit} was={was} />}
    </>
  );
}

/** The spot after the same characters it was after, thousands marks aside. */
function caretAfter(raw: string, at: number, shown: string, kind: DecimalKind, mark: string): number {
  const counts = (c: string) => kind !== "price" || c !== mark;
  let left = [...raw.slice(0, at)].filter(counts).length - Math.max(0, count(raw, counts) - count(shown, counts));
  let to = 0;
  while (to < shown.length && left > 0) {
    if (counts(shown[to])) left--;
    to++;
  }
  return to;
}

const count = (s: string, test: (c: string) => boolean) => [...s].filter(test).length;
