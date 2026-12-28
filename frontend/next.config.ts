import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // A stray package-lock.json at the user's home directory makes Next.js
  // misdetect the workspace root; pin it to this project explicitly.
  outputFileTracingRoot: path.join(__dirname),
  poweredByHeader: false,
  // Nobody else's page may show ours in a frame and catch the taps, and the
  // till's and menu's links (they are the key) do not travel to other sites.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
        ],
      },
      {
        // The pictures stay on the phone for a week, and are shown at once for a
        // month after that while a new copy is fetched. A new picture gets a new name.
        source: "/:folder(dishes|bg|icons)/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=2592000" }],
      },
    ];
  },
};

export default nextConfig;
