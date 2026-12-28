// What the till and the guest's menu may still offer. The server decides it
// (backend app/services/free_items.py, `Shelf`); this only reads its answer. A
// server from before that sends no `available`, and then it is as it was: a
// counted item is out at nothing, a dish made to order never is.

type Size = { id: string; available?: boolean; servings_left?: number | null };
export type OnTheTill = {
  id: string;
  current_stock: string;
  made_to_order: boolean;
  variants: Size[];
  available?: boolean;
  /** Counted: what is left after what open tables were already sent. */
  left?: string | null;
};

/** The till lets one line go up to this. */
export const MOST = 999;

export const leftOf = (item: OnTheTill) => Number(item.left ?? item.current_stock);

export const isOut = (item: OnTheTill) => (item.available === undefined ? !item.made_to_order && leftOf(item) <= 0 : !item.available);

export const sizeOut = (size: { available?: boolean }) => size.available === false;

/** How many of this item, at this size, one line of the order can hold.
 *  `others`: what its other lines hold of the same item. `sent`: how many of it
 *  this bill already sent, for a server that does not take those off itself.
 *  Two dishes of the same fish are not counted together here: the server says
 *  that with the total. */
export function roomFor(item: OnTheTill, sizeId: string | null, others: { sizeId: string | null; qty: number }[], sent: number): number {
  const size = item.variants.find((v) => v.id === sizeId);
  const sameSize = others.filter((o) => o.sizeId === sizeId).reduce((n, o) => n + o.qty, 0);
  if (size?.servings_left != null) return Math.max(0, size.servings_left - sameSize);
  // No size chosen yet, or an older server: nothing to hold it to.
  if (item.made_to_order && (item.available === undefined || !size)) return MOST;
  const left = item.left != null ? Number(item.left) : Number(item.current_stock) - sent;
  return Math.max(0, left - others.reduce((n, o) => n + o.qty, 0));
}

/** One tap on − or +. Less never takes more than one off, also when there is
 *  less left than the line holds; more stops at what there is. */
export const stepQty = (qty: number, delta: number, room: number) => (delta < 0 ? qty + delta : Math.max(qty, Math.min(room, qty + delta)));

/** The menu as it came in now, with every item that says the same as before
 *  kept as it was: only what changed is drawn again. */
export function keepSame<T extends { id: string }>(before: T[] | null, now: T[]): T[] {
  if (!before || before === now) return now;
  const old = new Map(before.map((i) => [i.id, i]));
  const next = now.map((i) => {
    const was = old.get(i.id);
    return was && JSON.stringify(was) === JSON.stringify(i) ? was : i;
  });
  return next.length === before.length && next.every((i, n) => i === before[n]) ? before : next;
}
