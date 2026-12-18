"use client";

import { useEffect } from "react";
import "./menu.css";

/** The guest's menu is read on a phone at the table, often outdoors — the same
 * forced light, high-contrast variant the POS uses, whatever the device says. */
export default function MenuLayout({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    // Remember the owner's theme and surface so leaving the menu route restores them.
    const root = document.documentElement;
    const previousTheme = root.getAttribute("data-theme");
    const previousSurface = root.getAttribute("data-surface");
    root.setAttribute("data-theme", "pos-light");
    root.setAttribute("data-surface", "menu");
    return () => {
      if (previousTheme) root.setAttribute("data-theme", previousTheme);
      else root.removeAttribute("data-theme");
      if (previousSurface) root.setAttribute("data-surface", previousSurface);
      else root.removeAttribute("data-surface");
    };
  }, []);

  return <div className="menu-root min-h-[100dvh]">{children}</div>;
}
