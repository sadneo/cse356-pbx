// Fails when Hangul characters appear in tracked source files.
// This demo tree is English-only for code, comments, docs and UI strings.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const IGNORED_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'coverage', '.pnpm-store']);
const CHECKED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.mdc',
  '.sql',
  '.xml',
  '.cfg',
  '.conf',
  '.yml',
  '.yaml',
  '.sh',
  '.css',
  '.tmpl',
  '.example',
]);

// Hangul syllables, jamo and compatibility jamo.
const HANGUL = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/;

/** Recursively collects files that should be checked. */
function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      yield* walk(full);
    } else if (CHECKED_EXTENSIONS.has(extname(entry)) || entry.startsWith('.env')) {
      yield full;
    }
  }
}

let violations = 0;
for (const file of walk(ROOT)) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (HANGUL.test(line)) {
      violations += 1;
      console.error(`${relative(ROOT, file)}:${index + 1}: non-English text found`);
    }
  });
}

if (violations > 0) {
  console.error(`\n${violations} line(s) contain Hangul. Please write code and docs in English.`);
  process.exit(1);
}
console.log('English-only check passed.');
