import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDatabase } from "./client";
import { requireDatabaseUrl } from "./env";

/**
 * Applies the Drizzle migrations (application tables) and then the hand-written SQL in
 * packages/db/sql (Kamailio schema and views). Both steps are idempotent.
 */
async function main(): Promise<void> {
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { db, client } = createDatabase(requireDatabaseUrl(), { max: 1 });

  try {
    console.log("Applying application migrations...");
    await migrate(db, { migrationsFolder: join(packageRoot, "drizzle") });

    const sqlDir = join(packageRoot, "sql");
    if (existsSync(sqlDir)) {
      const files = readdirSync(sqlDir)
        .filter((file) => file.endsWith(".sql"))
        .sort();
      for (const file of files) {
        console.log(`Applying ${file}...`);
        await client.unsafe(readFileSync(join(sqlDir, file), "utf8"));
      }
    }
    console.log("Database is up to date.");
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
