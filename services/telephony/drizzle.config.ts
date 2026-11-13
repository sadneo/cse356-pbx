import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./drizzle",
  // `drizzle-kit migrate` (the Compose stack) shares the journal location used by @pbx/runtime/database.
  migrations: { schema: "telephony" },
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});
