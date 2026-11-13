import { randomBytes } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { implement, ORPCError } from "@orpc/server";
import { generateCookie } from "hono/cookie";
import { parse as parseCookie } from "hono/utils/cookie";
import { operatorApi } from "@pbx/contracts/api";
import { tokenHash, verifyPassword } from "@pbx/runtime/auth";
import { databaseErrors, type RequestContext } from "@pbx/runtime/http";
import { operatorSessions } from "./schema.ts";
import { getTicket, listTickets } from "./support.ts";

const cookieName = "pbx_operator_session";
const token = (headers: Headers) => {
  const authorization = headers.get("authorization");
  return authorization?.startsWith("Bearer ")
    ? authorization.slice(7)
    : (parseCookie(headers.get("cookie") ?? "", cookieName)[cookieName] ?? "");
};

export function operatorRouter(
  db: PostgresJsDatabase,
  publicOrigin: URL,
  passwordWork: (work: () => Promise<boolean>) => Promise<boolean>,
) {
  const passwordHash = process.env.OPERATOR_PASSWORD_HASH;
  const version = passwordHash ? tokenHash(passwordHash) : "";
  let nextLoginAt = 0;
  const implementer = implement(operatorApi).$context<RequestContext>();
  const base = implementer.use(databaseErrors);
  const authenticated = implementer.middleware(async ({ context, next }) => {
    if (!passwordHash) throw new ORPCError("UNAUTHORIZED", { message: "Login required" });
    const hash = tokenHash(token(context.headers));
    const [session] = await db
      .select({ tokenHash: operatorSessions.tokenHash })
      .from(operatorSessions)
      .where(
        and(
          eq(operatorSessions.tokenHash, hash),
          gt(operatorSessions.expiresAt, new Date()),
          eq(operatorSessions.credentialVersion, version),
        ),
      );
    if (!session) throw new ORPCError("UNAUTHORIZED", { message: "Login required" });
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
