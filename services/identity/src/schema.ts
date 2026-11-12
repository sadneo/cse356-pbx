import { index, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { messagingTables } from "@pbx/runtime/messaging";

const identity = pgSchema("identity");
export const { outbox } = messagingTables(identity);
export const role = identity.enum("role", ["admin", "member"]);

export const businesses = identity.table("businesses", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  timezone: text("timezone").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const users = identity.table(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id")
      .notNull()
      .references(() => businesses.id),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    role: role("role").notNull(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
  },
  (table) => [index("users_business_idx").on(table.businessId)],
);

export const sessions = identity.table(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("sessions_expiry_idx").on(table.expiresAt)],
);
