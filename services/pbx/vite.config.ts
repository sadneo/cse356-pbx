import { defineConfig } from "vite";
import { serverConfig } from "@pbx/build";

export default defineConfig(serverConfig(new URL(".", import.meta.url), { migrations: true }));
