"use client";

import { useEffect, useRef, useState } from "react";
import { DishPhoto, dishLook, type DishStage } from "@/components/DishPhoto";
import { useLang } from "@/lib/i18n";
import { IconTickDraw } from "./menuIcons";

/** What was ordered, as columns of its own colours: at most four, and a dish
 *  with the same picture appears once. */
export function DishStripes({
  names,
  stage,
  size,
  dim = false,
}: {
  names: string[];
  stage: DishStage;
  size: number;
  dim?: boolean;
}) {
  const seen = new Set<string>();
  const shown: string[] = [];
  for (const n of names) {
    const look = dishLook(n);
    const key = look.photo ?? n;
    if (seen.has(key)) continue;
    seen.add(key);
    shown.push(n);
    if (shown.length === 4) break;
  }
  return (
    <div className="gm-stripes" aria-hidden>
      {shown.map((n, i) => (
        <DishPhoto
          key={n}
          name={n}
          stage={stage}
          size={size}
          dim={dim}
          eager
          className="!shrink"
          style={{ ["--i" as string]: i }}
        />
      ))}
    </div>
  );
}

export const BAND_STAGE: DishStage = { floor: 73.5, stand: 85, tall: 66, wide: 108, x: 50 };
const TALL_STAGE: DishStage = { floor: 66.4, stand: 77, tall: 30, wide: 124, x: 50 };

export type Landed = { number: string; place: string; names: string[] };

/** The order has landed: its dishes rise in their own colours, the number is
 *  read out large, then it all folds up into the band on the order's page.
 *  A tap skips it. With reduced motion it is not shown at all: the page
 *  underneath already says everything. */
export function OrderMoment({ landed, onDone }: { landed: Landed; onDone: () => void }) {
  const { t } = useLang();
  const [leaving, setLeaving] = useState(false);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      done.current();
      return;
    }
    const timer = window.setTimeout(() => setLeaving(true), 2500);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => done.current(), 640);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  return (
    <div
      className="gm-root gm-moment"
      data-folding={leaving}
      role="status"
      onClick={() => setLeaving(true)}
    >
      <DishStripes names={landed.names} stage={TALL_STAGE} size={844} />
      <div className="gm-moment-words">
        <span className="gm-moment-check" style={{ ["--i" as string]: 0 }}>
          <IconTickDraw className="h-9 w-9" />
        </span>
        <p className="mt-5 text-[34px] font-[720] leading-[38px] tracking-[-0.03em]" style={{ ["--i" as string]: 1 }}>
          {t("Pesanan masuk", "Order received")}
        </p>
        <p
          className="mt-1 text-[clamp(84px,33vw,128px)] font-[720] leading-none tracking-[-0.04em]"
          style={{ ["--i" as string]: 2 }}
        >
          {landed.number}
        </p>
        <p className="mt-2 text-[21px] font-[650] tracking-[-0.02em]" style={{ ["--i" as string]: 3 }}>
          {landed.place}
        </p>
      </div>
    </div>
  );
}
