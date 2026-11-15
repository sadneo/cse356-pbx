import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { requiredEnv } from "./http.ts";

export type Sql = ReturnType<typeof postgres>;
export type Database = PostgresJsDatabase;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export async function database(schema: string, migrationsFolder: string, { max = 5 } = {}) {
  const migrating = process.argv.includes("--migrate");
  const sql = postgres(requiredEnv("DATABASE_URL"), {
    max: migrating ? 1 : max,
    connect_timeout: 5,
  });
  if (migrating) {
    // Separate Jobs/replicas must not race a module's migrations.
    try {
      await sql`SELECT pg_advisory_lock(hashtext(${`pbx:migrate:${schema}`}))`;
      await migrate(drizzle(sql), { migrationsFolder, migrationsSchema: schema });
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtext(${`pbx:migrate:${schema}`}))`;
    }
    await sql.end();
    process.exit(0);
  }
  await sql`SELECT 1`;
  return { sql, db: drizzle(sql) };
}
