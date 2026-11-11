import { fileURLToPath } from "node:url";
import type { UserConfig } from "tsdown";

export function serverConfig(
  root: URL,
  { migrations = false, assets = [] as string[] } = {},
): UserConfig {
  return {
    cwd: fileURLToPath(root),
    entry: { main: "src/main.ts" },
    outDir: "dist",
    platform: "node",
    target: "node24.11",
    format: "esm",
    fixedExtension: true,
    dts: false,
    clean: true,
    minify: false,
    sourcemap: true,
    shims: true,
    failOnWarn: true,
    // Deployments contain only dist, without a node_modules directory.
    deps: { alwaysBundle: [/./], onlyBundle: false, onlyImport: [] },
    // Runtime data directories travel with the bundle, next to main.mjs.
    copy: [...(migrations ? ["drizzle"] : []), ...assets],
  };
}
