import { randomBytes } from "node:crypto";
import { and, asc, count, desc, eq, exists, gt, ilike, isNull, or, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { implement, ORPCError } from "@orpc/server";
import { generateCookie } from "hono/cookie";
import { operatorApi } from "@pbx/contracts/api";
import {
  billingClient,
  OPERATOR_SESSION_COOKIE,
  SESSION_COOKIE,
  sessionToken,
  tokenHash,
  verifyPassword,
  VIEW_TOKEN_PREFIX,
} from "@pbx/runtime/auth";
import { databaseErrors, type RequestContext } from "@pbx/runtime/http";
import { logger } from "@pbx/runtime/log";
import { businesses, operatorSessions, sessions, supportTickets, users } from "./schema.ts";
import { getTicket, listTickets } from "./support.ts";

const cookieName = OPERATOR_SESSION_COOKIE;
const token = (headers: Headers) => sessionToken(headers, cookieName);
const credentialVersion = () => {
  const passwordHash = process.env.OPERATOR_PASSWORD_HASH;
  return passwordHash ? tokenHash(passwordHash) : "";
};

/** Whether the token is an unexpired operator session for the current operator password. */
export async function operatorSessionValid(db: PostgresJsDatabase, value: string) {
  const version = credentialVersion();
  if (!version || !value) return false;
  const [session] = await db
    .select({ tokenHash: operatorSessions.tokenHash })
    .from(operatorSessions)
    .where(
      and(
        eq(operatorSessions.tokenHash, tokenHash(value)),
        gt(operatorSessions.expiresAt, new Date()),
        eq(operatorSessions.credentialVersion, version),
      ),
    );
  return !!session;
}

export function operatorRouter(
  db: PostgresJsDatabase,
  publicOrigin: URL,
  passwordWork: (work: () => Promise<boolean>) => Promise<boolean>,
) {
  const passwordHash = process.env.OPERATOR_PASSWORD_HASH;
  const version = credentialVersion();
  let nextLoginAt = 0;
  const implementer = implement(operatorApi).$context<RequestContext>();
  const base = implementer.use(databaseErrors);
  const authenticated = implementer.middleware(async ({ context, next }) => {
    if (!(await operatorSessionValid(db, token(context.headers))))
      throw new ORPCError("UNAUTHORIZED", { message: "Login required" });
    return next();
  });
  const cookie = (context: RequestContext, value: string, maxAge: number) => {
    context.responseHeaders.set(
      "set-cookie",
      generateCookie(cookieName, value, {
        path: "/api/v1/operator",
        httpOnly: true,
        sameSite: "Lax",
        secure: publicOrigin.protocol === "https:",
        maxAge,
      }),
    );
  };
  const listBusinesses = async (input: { q: string; limit: number; offset: number }) => {
    const literal = `%${input.q.replace(/[\\%_]/g, "\\$&")}%`;
    const member = db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.businessId, businesses.id), ilike(users.email, literal)));
    const filter = input.q ? or(ilike(businesses.name, literal), exists(member)) : undefined;
    const enabled = and(eq(users.businessId, businesses.id), isNull(users.disabledAt));
    const [rows, [matching]] = await Promise.all([
      db
        .select({
          id: businesses.id,
          name: businesses.name,
          createdAt: businesses.createdAt,
          adminEmail: sql<string | null>`(${db
            .select({ email: users.email })
            .from(users)
            .where(and(enabled, eq(users.role, "admin")))
            .orderBy(asc(users.id))
            .limit(1)})`,
          users: sql`(${db.select({ n: count() }).from(users).where(enabled)})`.mapWith(Number),
          openTickets: sql`(${db
            .select({ n: count() })
            .from(supportTickets)
            .where(
              and(eq(supportTickets.businessId, businesses.id), isNull(supportTickets.closedAt)),
            )})`.mapWith(Number),
        })
        .from(businesses)
        .where(filter)
        .orderBy(desc(businesses.createdAt), desc(businesses.id))
        .limit(input.limit)
        .offset(input.offset),
      db.select({ n: count() }).from(businesses).where(filter),
    ]);
    // A Billing outage leaves the status blank instead of hiding the list.
    const statuses = await Promise.allSettled(
      rows.map((row) => billingClient().status({ businessId: row.id })),
    );
    return {
      items: rows.map((row, index) => {
        const status = statuses[index];
        return {
          ...row,
          createdAt: row.createdAt.toISOString(),
          billingStatus: status?.status === "fulfilled" ? status.value.status : null,
        };
      }),
      total: matching?.n ?? 0,
    };
  };
  const startView = async (context: RequestContext, businessId: string) => {
    const [admin] = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(eq(users.businessId, businessId), eq(users.role, "admin"), isNull(users.disabledAt)),
      )
      .orderBy(asc(users.id))
      .limit(1);
    if (!admin)
      throw new ORPCError("NOT_FOUND", { message: "Business has no enabled administrator" });
    const value = `${VIEW_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const lifetime = 3600;
    await db.insert(sessions).values({
      tokenHash: tokenHash(value),
      userId: admin.id,
      expiresAt: new Date(Date.now() + lifetime * 1000),
    });
    logger.info({ businessId, userId: admin.id }, "operator_view_started");
    context.responseHeaders.set(
      "set-cookie",
      generateCookie(SESSION_COOKIE, value, {
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
        secure: publicOrigin.protocol === "https:",
        maxAge: lifetime,
      }),
    );
    return { token: value };
  };
  return base.router({
    operator: {
      auth: {
        login: base.operator.auth.login.handler(async ({ input, context }) => {
          // shortcut: throttling is per process; coordinate it if Identity scales beyond one replica.
          if (Date.now() < nextLoginAt)
            throw new ORPCError("TOO_MANY_REQUESTS", { message: "Please retry shortly" });
          nextLoginAt = Date.now() + 1000;
          if (
            !passwordHash ||
            !(await passwordWork(() => verifyPassword(input.password, passwordHash)))
          )
            throw new ORPCError("UNAUTHORIZED", { message: "Invalid credentials" });
          const value = randomBytes(32).toString("base64url");
          const lifetime = 8 * 3600;
          await db.insert(operatorSessions).values({
            tokenHash: tokenHash(value),
            expiresAt: new Date(Date.now() + lifetime * 1000),
            credentialVersion: version,
          });
          cookie(context, value, lifetime);
          return { token: value };
        }),
        me: base.operator.auth.me
          .use(authenticated)
          .handler(() => ({ username: "operator" as const })),
        logout: base.operator.auth.logout.handler(async ({ context }) => {
          await db
            .delete(operatorSessions)
            .where(eq(operatorSessions.tokenHash, tokenHash(token(context.headers))));
          cookie(context, "", 0);
          return { ok: true };
        }),
      },
      support: {
        tickets: {
          list: base.operator.support.tickets.list
            .use(authenticated)
            .handler(({ input }) => listTickets(db, input, null)),
          get: base.operator.support.tickets.get
            .use(authenticated)
            .handler(({ input }) => getTicket(db, input.id, null)),
        },
      },
      businesses: {
        list: base.operator.businesses.list
          .use(authenticated)
          .handler(({ input }) => listBusinesses(input)),
        view: base.operator.businesses.view
          .use(authenticated)
          .handler(({ input, context }) => startView(context, input.id)),
      },
    },
  });
}
