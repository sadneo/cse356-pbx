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
  build: { outDir: "dist/public", emptyOutDir: true },
  server: {
    proxy: {
      "/api/v1/auth": "http://localhost:3001",
      "/api/v1/users": "http://localhost:3001",
      "/api/v1/extensions": "http://localhost:3002",
      "/api/v1/me/softphone": "http://localhost:3002",
      "/api/v1/runtime": "http://localhost:3003",
      "/api/v1/calls": "http://localhost:3004",
      "/api/v1/billing": "http://localhost:3005",
      "/openapi.json": "http://localhost:3000",
    },
  },
});
