import type { PayMode } from "./pay-parts";

/** Everything typed or chosen in the payment window. It belongs to one order.
 *  A new field goes in here and nowhere else: then no other order can get it. */
export type PayTyped<Customer = unknown> = {
  /** The way that was picked, and whether the order was an ojol order then. */
  way: { mode: PayMode; ojol: boolean } | null;
  cashPart: string;
  tendered: string;
  customer: Customer | null;
  customerQuery: string;
  customerNew: { name: string; phone: string } | null;
  usePoints: boolean;
  voucherCode: string;
  billDiscount: string;
  managerPin: string;
  deliveryAddress: string;
  deliveryPhone: string;
};

export const NOTHING_TYPED: PayTyped<never> = {
  way: null,
  cashPart: "",
  tendered: "",
  customer: null,
  customerQuery: "",
  customerNew: null,
  usePoints: false,
  voucherCode: "",
  billDiscount: "",
  managerPin: "",
  deliveryAddress: "",
  deliveryPhone: "",
};

/** What was typed, by order. An order that is not in here has nothing typed. */
export type TypedByOrder<C = unknown> = Record<string, PayTyped<C>>;

export const payOf = <C>(all: TypedByOrder<C>, order: string): PayTyped<C> => all[order] ?? NOTHING_TYPED;

export const typeFor = <C>(all: TypedByOrder<C>, order: string, change: Partial<PayTyped<C>>): TypedByOrder<C> => ({
  ...all,
  [order]: { ...payOf(all, order), ...change },
});

/** The same order goes by another name from now on: it was new, and is saved. */
export function renameOrder<C>(all: TypedByOrder<C>, from: string, to: string): TypedByOrder<C> {
  if (from === to || !all[from]) return all;
  const { [from]: mine, ...rest } = all;
  return { ...rest, [to]: mine };
}

/** An ojol order is normally paid inside the app; anything else never is. */
export const payWay = (way: PayTyped["way"], ojol: boolean): PayMode => (way?.ojol === ojol ? way.mode : ojol ? "app" : "cash");

/** What may be written on the tablet for a reload: never a PIN, a name, a phone
 *  number or an address. The customer goes as the id the server knows. */
export type KeptPay = Pick<PayTyped, "way" | "cashPart" | "tendered" | "usePoints" | "voucherCode" | "billDiscount"> & { customerId: string | null };

/** Null when there is nothing to keep. */
export function keepPay({ way, cashPart, tendered, usePoints, voucherCode, billDiscount, customer }: PayTyped<{ id: string }>): KeptPay | null {
  const kept = { way, cashPart, tendered, usePoints, voucherCode, billDiscount, customerId: customer?.id ?? null };
  return Object.values(kept).some(Boolean) ? kept : null;
}
