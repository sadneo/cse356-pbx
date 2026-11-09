import { fileURLToPath } from "node:url";
import { type UserConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

export function serverConfig(root: URL, { migrations = false } = {}): UserConfig {
  return {
    root: fileURLToPath(root),
    publicDir: false,
    build: {
      ssr: "src/main.ts",
      outDir: "dist",
      minify: false,
      rolldownOptions: { output: { entryFileNames: "src/main.mjs" } },
    },
    ssr: { noExternal: true },
    plugins: migrations
      ? [viteStaticCopy({ environment: "ssr", targets: [{ src: "drizzle", dest: "." }] })]
      : [],
  };
}
