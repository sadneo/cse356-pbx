import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [
    tanstackRouter({
      target: "react",
      routesDirectory: "./src/client/routes",
      generatedRouteTree: "./src/client/routeTree.gen.ts",
      quoteStyle: "double",
      semicolons: true,
      autoCodeSplitting: true,
    }),
    react(),
  ],
  // apps/web/src/main.ts replaces this placeholder with a per-response nonce.
  html: { cspNonce: "__CSP_NONCE__" },
  build: { outDir: "dist/public", emptyOutDir: true },
  server: {
    proxy: {
      "/api/v1/auth": process.env.IDENTITY_URL ?? "http://localhost:3001",
      "/api/v1/users": process.env.IDENTITY_URL ?? "http://localhost:3001",
      "/api/v1/support": process.env.IDENTITY_URL ?? "http://localhost:3001",
      "/api/v1/operator": process.env.IDENTITY_URL ?? "http://localhost:3001",
      "/api/v1/extensions": process.env.PBX_URL ?? "http://localhost:3002",
      "/api/v1/me/softphone": process.env.PBX_URL ?? "http://localhost:3002",
      "/api/v1/runtime": process.env.TELEPHONY_URL ?? "http://localhost:3003",
      "/api/v1/calls": process.env.CALLS_MEDIA_URL ?? "http://localhost:3004",
      "/api/v1/audio-assets": process.env.CALLS_MEDIA_URL ?? "http://localhost:3004",
      "/api/v1/recordings": process.env.CALLS_MEDIA_URL ?? "http://localhost:3004",
      "/api/v1/mailboxes": process.env.CALLS_MEDIA_URL ?? "http://localhost:3004",
      "/api/v1/voicemail-messages": process.env.CALLS_MEDIA_URL ?? "http://localhost:3004",
      "/api/v1/billing": process.env.BILLING_URL ?? "http://localhost:3005",
      "/api/v1/numbers": process.env.PROVISIONING_URL ?? "http://localhost:3006",
      "/openapi.json": process.env.WEB_URL ?? "http://localhost:3000",
      "/config.json": process.env.WEB_URL ?? "http://localhost:3000",
    },
  },
});
