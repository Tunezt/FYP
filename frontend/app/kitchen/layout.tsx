"use client";

import { useLayoutEffect } from "react";

/** The kitchen screen hangs above a hot line under bright light — the same
 * forced light, high-contrast variant the POS uses. */
export default function KitchenLayout({ children }: { children: React.ReactNode }) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    // Remember the owner's theme so leaving the kiosk route does not wipe it.
    const previous = root.getAttribute("data-theme");
    root.setAttribute("data-theme", "pos-light");
    root.setAttribute("data-surface", "kitchen");
    return () => {
      root.removeAttribute("data-surface");
      if (previous) root.setAttribute("data-theme", previous);
      else root.removeAttribute("data-theme");
    };
  }, []);

  return <div className="min-h-screen select-none">{children}</div>;
}
