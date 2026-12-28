export type PayMode = "cash" | "qris" | "split" | "app";

/** What each way of paying brings in. The server refuses a sale whose parts do
 *  not add up to the bill. `cashPart` is what was typed as the cash half of a
 *  split; once points cover the whole bill nothing is left to split. */
export function payParts(mode: PayMode, due: number, cashPart: string): { cash: number; qris: number; app: number } {
  if (mode === "app") return { cash: 0, qris: 0, app: due };
  const cash = mode === "cash" ? due : mode === "qris" || due === 0 ? 0 : Number(cashPart || 0);
  return { cash, qris: due - cash, app: 0 };
}
