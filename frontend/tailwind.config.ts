import type { Config } from "tailwindcss";

const config: Config = {
  // The app's own theme switch (data-theme on <html>), not the OS setting:
  // `dark:` must agree with the tokens in globals.css.
  darkMode: ["selector", '[data-theme="dark"]'],
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./lib/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-display)", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "sans-serif"],
        // Titles and the big figures (see .page-title / .figure in globals.css).
        display: ["var(--font-display)", "-apple-system", "sans-serif"],
      },
      // Weights belong to the typeface: Urbanist on the owner's side runs a
      // little heavier by day and lighter by night, Figtree at the counter
      // keeps the ordinary steps (--w-* in globals.css).
      fontWeight: {
        normal: "var(--w-normal)",
        medium: "var(--w-medium)",
        semibold: "var(--w-semibold)",
        bold: "var(--w-bold)",
      },
      colors: {
        // The teal family. Prefer the CSS tokens (--accent, --accent-fill) in
        // components: they follow the theme.
        accent: {
          50: "#eef5f4",
          100: "#d9e9e6",
          200: "#bcd6d2",
          300: "#a0c9c5",
          400: "#76a5a2",
          500: "#5f8787",
          600: "#3b6d66",
          700: "#1f5753",
          800: "#194240",
          900: "#060a0b",
        },
      },
      // One radius scale. Panes and sheets take theirs from the side of the
      // counter they are on (--pane-radius, --sheet-radius); fields and inner
      // blocks 16, tiles 12. Buttons, chips and segmented controls are pills.
      borderRadius: {
        lg: "0.625rem",
        xl: "0.75rem",
        "2xl": "1rem",
        "3xl": "var(--pane-radius)",
        "4xl": "var(--sheet-radius)",
      },
      boxShadow: {
        glass: "var(--shadow-card)",
        pop: "var(--shadow-float)",
        key: "var(--shadow-raised)",
      },
      animation: {
        "scale-in": "scaleIn 0.22s cubic-bezier(0.22, 1, 0.36, 1) backwards",
        shimmer: "shimmer 1.6s linear infinite",
      },
      keyframes: {
        scaleIn: {
          from: { opacity: "0", transform: "scale(0.97)" },
        },
        shimmer: {
          from: { backgroundPosition: "200% 0" },
          to: { backgroundPosition: "-200% 0" },
        },
      },
    },
  },
  plugins: [],
};

export default config;
