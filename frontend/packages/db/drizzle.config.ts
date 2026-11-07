import { defineConfig } from "drizzle-kit";

// `drizzle-kit generate` only reads the schema, it never connects to the database.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgres://pbx@127.0.0.1:55432/pbx",
  },
});
