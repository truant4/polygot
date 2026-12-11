import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Tailwind v4 is compiled through its Turbopack loader on every CSS file.
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
