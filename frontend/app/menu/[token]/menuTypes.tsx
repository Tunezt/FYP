import { BrandMark } from "@/components/ui";
import {
  identityKey,
  type Modifier,
  type ModifierGroup,
  type Selection,
  type Variant,
} from "@/lib/choices";
import { formatRupiah } from "@/lib/format";

export type MenuItem = {
  id: string;
  name: string;
  unit: string;
  sell_price: string;
  available: boolean;
  made_to_order: boolean;
  menu_category?: string | null;
  variants: Variant[];
  modifier_groups: ModifierGroup[];
  /** Promos open on it right now, by name. Not sent by an older server. */
  promos?: string[];
  /** Free items its promos cannot give right now, by name: sold out. */
  free_out?: string[];
  /** What one costs with them, when that is simply less than `sell_price`. */
  promo_price?: string | null;
};

/** A free item a promo adds. Its list price is in the subtotal, and the promo takes it off again. */
export type Bonus = { item_id: string; name: string; size: string | null; quantity: string; unit_price: string; promo_name: string };

export type Menu = {
  business_name: string;
  language_preference?: string;
  timezone?: string | null;
  items: MenuItem[];
};

export type CartLine = {
  uid: string;
  item: MenuItem;
  variant: Variant | null;
  modifiers: Modifier[];
  qty: number;
  notes: string;
};

export type SavedLine = {
  item_id: string;
  variant_id: string | null;
  modifier_ids: string[];
  qty: number;
  notes: string;
};

export type Quote = {
  /** The lines asked for, in the same order. */
  lines?: { unit_price: string }[];
  /** They go on a bill that is already open: every figure is what they add to it, below zero when they earn it a promo. */
  joins?: boolean;
  bonus?: Bonus[];
  /** Free items a promo would add, but they are sold out. */
  bonus_out?: Bonus[];
  promos?: string[];
  promo_total?: string;
  subtotal: string;
  service_charge: string;
  tax_total: string;
  tax_inclusive: boolean;
  tax_label?: string;
  tax_rate?: string;
  rounding: string;
  total: string;
};

export type TicketLine = {
  item_id: string;
  variant_id?: string | null;
  modifier_ids?: string[];
  name: string;
  modifiers: string[];
  quantity: string;
  unit_price: string;
  line_total: string;
  notes: string | null;
  mine: boolean;
  sent: boolean;
  round?: number;
  sent_batch?: number | null;
};

export type Ticket = {
  id: string;
  code: string;
  status: "open" | "completed" | "voided" | "refunded";
  order_type: string;
  table_label: string | null;
  guest_name: string | null;
  note: string | null;
  placed_at: string;
  /** Paid or cancelled at. Not there: still open, or an older server. */
  closed_at?: string | null;
  lines: TicketLine[];
  bonus?: Bonus[];
  bonus_out?: Bonus[];
  discount_total?: string;
  promo_total?: string;
  voucher_total?: string;
  subtotal: string;
  service_charge: string;
  tax_total: string;
  tax_label?: string;
  tax_rate?: string;
  tax_inclusive?: boolean;
  rounding: string;
  total: string;
  is_estimate: boolean;
  receipt_code?: string | null;
  kitchen_state: "new" | "preparing" | "ready" | "done" | null;
  access_key: string | null;
  revised: boolean;
  order_no: string | null;
  batch_no: number;
  stage: "waiting" | "sent" | "pay" | "paid" | "cancelled";
  can_add: boolean;
  /** Paid once, also when it has been cancelled since. */
  was_paid: boolean;
};

export type OrderType = "dine_in" | "takeaway";

export const lineKey = (l: CartLine) =>
  identityKey(
    l.item.id,
    l.variant?.id ?? null,
    l.modifiers.map((m) => m.id),
    l.notes
  );

export const linePrice = (l: CartLine) =>
  Number(l.variant?.sell_price ?? l.item.sell_price) +
  l.modifiers.reduce((s, m) => s + Number(m.price_delta), 0);

export const lineSelection = (l: CartLine): Selection => {
  const chosen: Record<string, string[]> = {};
  for (const g of l.item.modifier_groups) {
    const ids = l.modifiers
      .filter((m) => g.modifiers.some((x) => x.id === m.id))
      .map((m) => m.id);
    if (ids.length) chosen[g.id] = ids;
  }
  return { variantId: l.variant?.id ?? null, chosen, qty: l.qty, notes: l.notes };
};

/** "8" is read as "Meja 8"; a table that already has a name keeps it. */
export const tableName = (label: string, en: boolean) =>
  /^\d+$/.test(label) ? `${en ? "Table" : "Meja"} ${label}` : label;

/** "Teh gratis sedang habis": said wherever the free item would have been promised. */
export const freeOutText = (names: string[], en: boolean) =>
  en ? `Free ${names.join(" and ")} ${names.length > 1 ? "are" : "is"} sold out right now` : `${names.join(" dan ")} gratis sedang habis`;

/** The tax, service and rounding rows carry their sign the way the receipt does. */
export const signedRupiah = (amount: number | string) => {
  const n = Number(amount);
  return `${n < 0 ? "− " : "+ "}${formatRupiah(Math.abs(n))}`;
};

/** The sign, in ink on whatever colour is behind it (or in the colour given). */
export function MenuBrand({
  name,
  compact = false,
  logoWidth = compact ? "!w-[117px]" : "!w-[156px]",
  className = "text-[#18191d]",
}: {
  name: string;
  compact?: boolean;
  /** Only for the drawn logo; a written name takes the room it needs. */
  logoWidth?: string;
  className?: string;
}) {
  const isPoernama = name.trim().toLowerCase() === "poernama";
  const cls = isPoernama
    ? logoWidth
    : compact
      ? "max-w-full !text-[19px]"
      : "max-w-full !text-[25px]";
  return <BrandMark name={name} size={compact ? "sm" : "md"} className={`${cls} ${className}`} />;
}

/** A page that could not open still says whose page it is. */
export function TroublePage({
  brand,
  title,
  text,
  children,
}: {
  brand: string;
  title: string;
  text: string;
  children: React.ReactNode;
}) {
  return (
    <main className="mx-auto flex min-h-[100dvh] max-w-md items-center justify-center px-6 pb-[14dvh] pt-10">
      <div className="w-full max-w-sm text-center">
        <div className="flex justify-center">
          <MenuBrand name={brand} />
        </div>
        <h1 className="mt-8 text-[24px] font-[720] leading-[30px] tracking-[-0.025em] [text-wrap:balance]">{title}</h1>
        <p className="mt-2 text-[15px] font-medium leading-[21px] text-[#555860] [text-wrap:balance]">{text}</p>
        {children}
      </div>
    </main>
  );
}
