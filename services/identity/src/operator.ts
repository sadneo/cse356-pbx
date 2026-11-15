import { randomBytes } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { implement, ORPCError } from "@orpc/server";
import { generateCookie } from "hono/cookie";
import { operatorApi } from "@pbx/contracts/api";
import {
  OPERATOR_SESSION_COOKIE,
  sessionToken,
  tokenHash,
  verifyPassword,
} from "@pbx/runtime/auth";
import { databaseErrors, type RequestContext } from "@pbx/runtime/http";
import { operatorSessions } from "./schema.ts";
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
    },
  });
}
