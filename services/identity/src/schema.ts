import { sql } from "drizzle-orm";
import { check, index, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";

const identity = pgSchema("identity");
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

export const supportTickets = identity.table(
  "support_tickets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id")
      .notNull()
      .references(() => businesses.id),
    openedByUserId: uuid("opened_by_user_id")
      .notNull()
      .references(() => users.id),
    subject: text("subject").notNull(),
    description: text("description").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true, precision: 3 }),
    closedByUserId: uuid("closed_by_user_id").references(() => users.id),
  },
  (table) => [
    check(
      "support_subject_length",
      sql`char_length(${table.subject}) BETWEEN 1 AND 200 AND ${table.subject} ~ '[^[:space:]]'`,
    ),
    check(
      "support_description_length",
      sql`char_length(${table.description}) BETWEEN 1 AND 4000 AND ${table.description} ~ '[^[:space:]]'`,
    ),
    check("support_closure", sql`(${table.closedAt} IS NULL) = (${table.closedByUserId} IS NULL)`),
    // Ascending columns: a backward scan serves the newest-first lists. Drizzle's .desc() builds
    // DESC NULLS LAST, which ORDER BY ... DESC (NULLS FIRST) cannot use.
    index("support_business_created_idx").on(table.businessId, table.createdAt, table.id),
    index("support_created_idx").on(table.createdAt, table.id),
  ],
);

export const operatorSessions = identity.table(
  "operator_sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    credentialVersion: text("credential_version").notNull(),
  },
  (table) => [index("operator_sessions_expiry_idx").on(table.expiresAt)],
);
