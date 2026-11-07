import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Self-contained server.js for the container image (frontend/image.nix).
  output: "standalone",
  // Workspace packages ship TypeScript sources, so Next.js must compile them.
  transpilePackages: ["@pbx/db", "@pbx/ivr"],
  poweredByHeader: false,
  // The dashboard and the FreeSWITCH config endpoints share one deployable for now.
  reactStrictMode: true,
};

export default nextConfig;
