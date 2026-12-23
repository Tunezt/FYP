import type { Viewport } from "next";
import { PosShell } from "@/components/pos/PosShell";
import "./pos.css";

// The on-screen keyboard shrinks the page instead of covering it, so the
// button at the foot of a panel stays reachable while the cashier types.
export const viewport: Viewport = { interactiveWidget: "resizes-content" };

export default function PosLayout({ children }: { children: React.ReactNode }) {
  return <PosShell>{children}</PosShell>;
}
