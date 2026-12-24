"use client";

import { useEffect, useRef, useState } from "react";
import { useLang } from "@/lib/i18n";
import { useSettle } from "./layers";
import { IconTickDraw } from "./menuIcons";
import { MenuBrand } from "./menuTypes";

export type Landed = { number: string; place: string };

/** The order has landed: one dark, quiet screen where the tick draws itself and
 *  the number rises, then it lifts off the order's page underneath. A tap skips
 *  it. With reduced motion it is not shown at all: the page underneath already
 *  says everything. */
export function OrderMoment({
  landed,
  brand,
  onDone,
}: {
  landed: Landed;
  brand: string | null;
  onDone: () => void;
}) {
  const { t } = useLang();
  const [leaving, setLeaving] = useState(false);
  useSettle(leaving);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      done.current();
      return;
    }
    const timer = window.setTimeout(() => setLeaving(true), 2900);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => done.current(), 760);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  return (
    <div
      className="gm-root gm-moment"
      data-folding={leaving}
      role="status"
      onClick={() => setLeaving(true)}
    >
      <div className="gm-moment-words">
        <div className="gm-moment-brand">
          {brand && <MenuBrand name={brand} logoWidth="!w-[132px]" className="text-white" />}
        </div>
        <IconTickDraw className="h-14 w-14" />
        <p className="gm-moment-title">{t("Pesanan masuk", "Order received")}</p>
        <p className="gm-moment-number" data-long={landed.number.length > 4}>
          {landed.number}
        </p>
        <p className="gm-moment-place">{landed.place}</p>
      </div>
    </div>
  );
}
