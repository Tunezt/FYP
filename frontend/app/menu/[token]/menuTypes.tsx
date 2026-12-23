import { BrandMark } from "@/components/ui";
import {
  identityKey,
  type Modifier,
  type ModifierGroup,
  type Selection,
  type Variant,
} from "@/lib/choices";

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
};

export type Menu = {
  business_name: string;
  language_preference?: string;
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
  lines: TicketLine[];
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

/** The sign, in ink on whatever colour is behind it. */
export function MenuBrand({ name, compact = false }: { name: string; compact?: boolean }) {
  const isPoernama = name.trim().toLowerCase() === "poernama";
  const cls = isPoernama
    ? compact
      ? "!w-[117px]"
      : "!w-[156px]"
    : compact
      ? "max-w-full !text-[19px]"
      : "max-w-full !text-[25px]";
  return <BrandMark name={name} size={compact ? "sm" : "md"} className={`text-[#18191d] ${cls}`} />;
}
