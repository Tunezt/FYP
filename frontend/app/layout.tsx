import type { Metadata, Viewport } from "next";
import { Figtree, Urbanist } from "next/font/google";
import { LangProvider } from "@/lib/i18n";
import "./globals.css";

// Two voices, one per side of the counter. Urbanist is the owner's dashboard;
// Figtree is the till, the kitchen, the guest menu and the receipt, where
// figures have to line up. globals.css decides which one a screen speaks with
// (--font-display / --font-inter), so components never name a typeface.
// A guest on a phone line never sees Urbanist, so it is not fetched ahead: a
// dashboard page asks for it itself, once, and then has it.
const urbanist = Urbanist({ subsets: ["latin"], variable: "--font-urbanist", display: "swap", preload: false });
const figtree = Figtree({ subsets: ["latin"], variable: "--font-figtree", display: "swap" });

export const metadata: Metadata = {
  title: "Poernama",
  description: "Sistem Poernama",
  // Meta Business domain verification for the Poernama portfolio: must sit in
  // the server-rendered <head>, so it lives here and not in client code.
  // One code per domain Meta checks: poernama-zeta.vercel.app, then poernama.com.
  // Both stay; removing one un-verifies that domain.
  other: {
    "facebook-domain-verification": [
      "w6inzuyav8bdljzf4r98z0tvii4wfv",
      "zwh76t284pgh878lwv545099eqkvqr",
    ],
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#cbd9db" },
    { media: "(prefers-color-scheme: dark)", color: "#060a0b" },
  ],
};

// Applies a saved dark preference before first paint so there's no flash of the
// (default) light theme on reload. Light is the default; only "dark" opts in.
// Because it mutates <html> before hydration, <html> carries suppressHydrationWarning
// (one level deep only — mismatches in children are still reported).
const themeInitScript = `(function(){try{if(localStorage.getItem("theme")==="dark"){document.documentElement.setAttribute("data-theme","dark");}}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="id" className={`${urbanist.variable} ${figtree.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
        {/* Every page asks our server something first thing: meet it while the scripts are still coming. */}
        {process.env.NEXT_PUBLIC_API_URL && <link rel="preconnect" href={process.env.NEXT_PUBLIC_API_URL} crossOrigin="anonymous" />}
      </head>
      <body className="font-sans">
        <LangProvider>{children}</LangProvider>
      </body>
    </html>
  );
}
