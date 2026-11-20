import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { gatewayConfig } from "./src/config.ts";

// Dev server only (compose.yaml): mirrors the platform Ingress routes in flake/nixos/platform/services.nix.
const routes = {
  "/api/v1/auth": "identity",
  "/api/v1/users": "identity",
  "/api/v1/support": "identity",
  // Before /api/v1/operator: the proxy uses the first matching prefix.
  "/api/v1/operator/billing": "billing",
  "/api/v1/operator": "identity",
  "/api/v1/extensions": "telephony",
  "/api/v1/me/softphone": "telephony",
  "/api/v1/call-features": "telephony",
  "/api/v1/number-routes": "telephony",
  "/api/v1/caller-blocklist": "telephony",
  "/api/v1/runtime": "telephony",
  "/api/v1/calls": "calls-media",
  "/api/v1/audio-assets": "calls-media",
  "/api/v1/recordings": "calls-media",
  "/api/v1/mailboxes": "calls-media",
  "/api/v1/voicemail-messages": "calls-media",
  "/api/v1/billing": "billing",
  "/api/v1/numbers": "provisioning",
};

// The web server's /config.json, served by Vite so the dev stack needs no built client.
const devConfig: Plugin = {
  name: "pbx-dev-config",
  configureServer(server) {
    server.middlewares.use("/config.json", (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(gatewayConfig(process.env).publicConfig));
    });
  },
};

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
    devConfig,
  ],
  // apps/web/src/main.ts replaces this placeholder with a per-response nonce.
  html: { cspNonce: "__CSP_NONCE__" },
  build: { outDir: "dist/public", emptyOutDir: true },
  server: {
    proxy: Object.fromEntries(
      Object.entries(routes).map(([path, service]) => [path, `http://${service}:3000`]),
    ),
  },
});
