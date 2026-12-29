// When the till asks about a shift that was forgotten on another day.

/** The question never comes in the middle of an order or over another window.
 *  It is not dropped then: it comes once nothing is typed any more, no table's
 *  bill is open and the window is closed. */
export const asksNow = (o: { waiting: boolean; old: boolean; lines: number; bill: boolean; windows: unknown[] }): boolean =>
  o.waiting && o.old && o.lines === 0 && !o.bill && !o.windows.some(Boolean);

/** "Lanjut saja" is kept on the tablet for each shift by itself, for one business day:
 *  one line "<shift> <day>" each. A page from before kept a single such line. */
const kept = (stored: string | null): string[] => (stored ?? "").split("\n").filter(Boolean);

export const goesOn = (stored: string | null, shift: string, day: string): boolean => kept(stored).includes(`${shift} ${day}`);

/** What to keep once this shift was told to go on. Answers of other days are over. */
export const withGoOn = (stored: string | null, shift: string, day: string): string =>
  [...kept(stored).filter((l) => l.endsWith(` ${day}`) && l !== `${shift} ${day}`), `${shift} ${day}`].join("\n");
