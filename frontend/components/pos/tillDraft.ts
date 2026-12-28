import type { KeptPay } from "@/lib/pay-typed";
import type { ActiveOrder } from "@/lib/pos";

/** The order being typed, kept on this tablet (kasir-4) so a reload or a locked
 *  till does not lose it. Only what is not on the server yet: once it is sent,
 *  saved, paid or cleared, this is gone. Never a PIN or a customer's details. */
const KEY = "wp_till_draft";

export type DraftLine = {
  uid: string;
  item_id: string;
  name: string;
  variant_id: string | null;
  modifier_ids: string[];
  qty: number;
  discount: number;
  notes: string;
  guest: string | null;
};

/** A request whose answer never came: it may have arrived all the same. */
export type Unsure = "send" | "hold" | "pay" | null;

export type TillDraft = {
  v: 1;
  /** Which café's till this was typed on. */
  door: string;
  staffId: string;
  staffName: string;
  shiftId: string | null;
  at: string;
  cart: DraftLine[];
  orderType: string;
  guestName: string;
  tableLabel: string;
  externalRef: string;
  billDiscount: string;
  voucherCode: string;
  /** What was typed in the payment window. Missing: nothing, or an older page wrote this. */
  pay?: KeptPay;
  /** The open order being changed, as the till last knew it. */
  seen: ActiveOrder | null;
  /** The references go along, so trying again after a reload is still the same submission. */
  holdRef: string;
  payRef: string;
  unsure: Unsure;
  /** What was in the cart at the first payment that got no answer. */
  firstPaid?: string | null;
};

export function readDraft(door: string): TillDraft | null {
  try {
    const d = JSON.parse(localStorage.getItem(KEY) ?? "null") as TillDraft | null;
    return d && d.v === 1 && d.door === door && Array.isArray(d.cart) && (d.cart.length > 0 || (d.seen && (d.unsure === "pay" || d.pay))) ? d : null;
  } catch {
    return null;
  }
}

export function writeDraft(d: TillDraft | null) {
  try {
    if (d) localStorage.setItem(KEY, JSON.stringify(d));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage blocked or full: the till works, it just forgets on a reload */
  }
}
