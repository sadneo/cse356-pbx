import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { serverConfig } from "@pbx/build";

export default defineConfig(({ mode }) =>
  mode === "server"
    ? serverConfig(new URL(".", import.meta.url))
    : {
        root: fileURLToPath(new URL(".", import.meta.url)),
        build: { outDir: "dist/public", emptyOutDir: true },
        server: {
          proxy: {
            "/api/v1/auth": "http://localhost:3001",
            "/api/v1/users": "http://localhost:3001",
            "/api/v1/extensions": "http://localhost:3002",
            "/api/v1/me/softphone": "http://localhost:3002",
            "/api/v1/runtime": "http://localhost:3003",
            "/api/v1/calls": "http://localhost:3004",
            "/openapi.json": "http://localhost:3000",
          },
        },
      },
);
