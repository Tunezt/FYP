// The form for a sale that was written on paper: what it never fills in by itself.

export type PayMethod = "cash" | "qris" | "transfer";
export type Slip = { staffId: string; method: PayMethod | null; note: string };

/** Every slip starts like this, also the next one. How it was paid and who served
 *  decide whose drawer the cash is expected in: a guess would be saved as an answer. */
export const blankSlip = (): Slip => ({ staffId: "", method: null, note: "" });

/** Who served. Only a café with one cashier has nothing to ask. */
export const cashierOf = (chosen: string, active: { id: string }[]): string =>
  chosen || (active.length === 1 ? active[0].id : "");

/** Something was typed or chosen, so closing the form asks first. */
export const slipBegun = (s: Slip): boolean => s.staffId !== "" || s.method !== null || s.note.trim() !== "";
