// Converts CRLF line endings to LF for text files in this demo tree.
//
// Shell scripts, Dockerfiles and telephony configs are consumed inside Linux containers where a
// stray carriage return breaks parsing (for example `#!/bin/sh\r`). Windows editors and git
// autocrlf can reintroduce CRLF, so run `pnpm normalize:eol` before building the infra images.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const IGNORED_DIRS = new Set(["node_modules", ".git", ".next", "dist", "coverage", ".pnpm-store"]);
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".wav",
  ".pcap",
  ".ico",
  ".zip",
]);

/** Recursively yields every file path below `dir`, skipping ignored directories. */
function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      yield* walk(full);
    } else {
      yield full;
    }
  }
}

let converted = 0;
for (const file of walk(ROOT)) {
  const dot = file.lastIndexOf(".");
  if (dot !== -1 && BINARY_EXTENSIONS.has(file.slice(dot).toLowerCase())) continue;
  if (file.endsWith(".log") || file.endsWith("pnpm-lock.yaml")) continue;

  const raw = readFileSync(file);
  if (raw.includes(0)) continue; // Skip anything that looks binary.
  const text = raw.toString("utf8");
  if (!text.includes("\r\n")) continue;

  writeFileSync(file, text.replace(/\r\n/g, "\n"));
  converted += 1;
  console.log(`converted ${relative(ROOT, file)}`);
}

console.log(
  converted === 0 ? "All files already use LF." : `Converted ${converted} file(s) to LF.`,
);
