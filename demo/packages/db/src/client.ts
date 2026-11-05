import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export interface DatabaseHandle {
  db: ReturnType<typeof drizzle<typeof schema>>;
  /** Underlying postgres.js client, for raw SQL and for closing the pool. */
  client: ReturnType<typeof postgres>;
}

export type Database = DatabaseHandle['db'];

/** Opens a connection pool and wraps it with Drizzle. */
export function createDatabase(url: string, options: { max?: number } = {}): DatabaseHandle {
  const client = postgres(url, {
    max: options.max ?? 10,
    // Migrations print harmless notices such as "relation already exists, skipping".
    onnotice: () => undefined,
  });
  return { db: drizzle(client, { schema }), client };
}

const globalForDatabase = globalThis as unknown as { __pbxDatabase?: DatabaseHandle };

/**
 * Shared handle for the Next.js server. The instance is cached on `globalThis` so development
 * hot reloads do not open a new pool on every edit.
 */
export function getDatabase(): Database {
  if (!globalForDatabase.__pbxDatabase) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    globalForDatabase.__pbxDatabase = createDatabase(url);
  }
  return globalForDatabase.__pbxDatabase.db;
}
