import { DishPhoto } from "@/components/DishPhoto";

const SIZES = { sm: ["till-shot-sm", 68], md: ["", 76], lg: ["till-shot-lg", 94] } as const;

/** A dish's picture on the till. Decorative: the name is always beside it. */
export function PosPhoto({ name, size = "md", dim = false }: { name: string; size?: keyof typeof SIZES; dim?: boolean }) {
  const [cls, px] = SIZES[size];
  return <DishPhoto name={name} size={px} dim={dim} className={`till-shot ${cls}`} />;
}
