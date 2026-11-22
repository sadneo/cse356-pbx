import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq, gt, isNull } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import { generateCookie } from "hono/cookie";
import type { Actor } from "@pbx/contracts";
import { identityApi, identityRpc } from "@pbx/contracts/api";
import { database } from "@pbx/runtime/database";
import {
  hashPassword,
  requirePaid,
  verifyPassword,
  sessionToken,
  tokenHash,
  SESSION_COOKIE,
  VIEW_TOKEN_PREFIX,
} from "@pbx/runtime/auth";
import {
  createApp,
  databaseErrors,
  listen,
  mountApi,
  requiredEnv,
  requireInternal,
  type RequestContext,
} from "@pbx/runtime/http";
import { businesses, sessions, supportTickets, users } from "./schema.ts";
import { hashingGate } from "./gate.ts";
import { getTicket, listTickets } from "./support.ts";
import { operatorRouter, operatorSessionValid } from "./operator.ts";

const { sql, db } = await database(
  "identity",
  fileURLToPath(new URL("./drizzle", import.meta.url)),
);
const publicOrigin = new URL(requiredEnv("PUBLIC_ORIGIN"));
// Each argon2 hash takes 64 MiB (packages/runtime/src/auth.ts); the identity pod is capped at
// 384Mi (flake/nixos/platform/services.nix). Two at once stays well clear of an OOM kill of the
// only replica. Scale by adding replicas, not this number. Logins wait for a slot, not fail.
const maxHashWaitMs = 5000;
const passwordWork = hashingGate(2, 100, maxHashWaitMs);

// Runs hashing through the gate and, when it sheds, tells the client how long to back off.
async function hashing<T>(work: () => Promise<T>, context: RequestContext): Promise<T> {
  try {
    return await passwordWork(work, context.signal);
  } catch (error) {
    if (error instanceof ORPCError && error.code === "TOO_MANY_REQUESTS")
      context.responseHeaders.set("retry-after", String(Math.ceil(maxHashWaitMs / 1000)));
    throw error;
  }
}

const publicUser = (user: typeof users.$inferSelect): Actor => ({
  userId: user.id,
  businessId: user.businessId,
  role: user.role,
  name: user.name,
  readOnly: false,
});
const member = (user: typeof users.$inferSelect) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
});

async function authenticate(token: string): Promise<Actor> {
  const [row] = await db
    .select({ user: users })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(
      and(
        eq(sessions.tokenHash, tokenHash(token)),
        gt(sessions.expiresAt, new Date()),
        isNull(users.disabledAt),
      ),
    );
  if (!row) throw new ORPCError("UNAUTHORIZED", { message: "Login required" });
  return { ...publicUser(row.user), readOnly: token.startsWith(VIEW_TOKEN_PREFIX) };
}

function cookie(context: RequestContext, token: string, maxAge: number) {
  context.responseHeaders.set(
    "set-cookie",
    generateCookie(SESSION_COOKIE, token, {
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
      maxAge,
      secure: publicOrigin.protocol === "https:",
    }),
  );
}

async function login(context: RequestContext, user: typeof users.$inferSelect) {
  const token = randomBytes(32).toString("base64url");
  const lifetime = 7 * 24 * 3600;
  await db.insert(sessions).values({
    tokenHash: tokenHash(token),
    userId: user.id,
    expiresAt: new Date(Date.now() + lifetime * 1000),
  });
  cookie(context, token, lifetime);
  return { token, actor: publicUser(user) };
}

const implementer = implement(identityApi).$context<RequestContext>();
const base = implementer.use(databaseErrors);
const authenticated = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await authenticate(sessionToken(context.headers)) } }),
);
const adminOnly = implementer.middleware(async ({ context, next }) => {
  const actor = await authenticate(sessionToken(context.headers));
  if (actor.role !== "admin") throw new ORPCError("FORBIDDEN", { message: "Admin required" });
  await requirePaid(actor.businessId);
  return next({ context: { actor } });
});

const router = implementer.router({
  auth: {
    signup: base.auth.signup.handler(async ({ input, context }) => {
      const passwordHash = await hashing(() => hashPassword(input.password), context);
      const user = await db.transaction(async (tx) => {
        const [business] = await tx
          .insert(businesses)
          .values({ name: input.businessName, timezone: input.timezone })
          .returning();
        if (!business) throw new Error("Business insert returned no row");
        const [created] = await tx
          .insert(users)
          .values({
            businessId: business.id,
            name: input.name,
            email: input.email,
            passwordHash,
            role: "admin",
          })
          .returning();
        if (!created) throw new Error("User insert returned no row");
        return created;
      });
      return login(context, user);
    }),
    login: base.auth.login.handler(async ({ input, context }) => {
      const [user] = await db
        .select()
        .from(users)
        .where(and(eq(users.email, input.email), isNull(users.disabledAt)));
      if (
        !user ||
        !(await hashing(() => verifyPassword(input.password, user.passwordHash), context))
      )
        throw new ORPCError("UNAUTHORIZED", { message: "Invalid email or password" });
      return login(context, user);
    }),
    logout: base.auth.logout.handler(async ({ context }) => {
      await db
        .delete(sessions)
        .where(eq(sessions.tokenHash, tokenHash(sessionToken(context.headers))));
      cookie(context, "", 0);
      return { ok: true };
    }),
    me: base.auth.me.use(authenticated).handler(({ context }) => context.actor),
  },
  users: {
    list: base.users.list.use(adminOnly).handler(async ({ context }) => {
      return (
        await db.select().from(users).where(eq(users.businessId, context.actor.businessId))
      ).map(member);
    }),
    create: base.users.create.use(adminOnly).handler(async ({ input, context }) => {
      const passwordHash = await hashing(() => hashPassword(input.password), context);
      const [user] = await db
        .insert(users)
        .values({
          businessId: context.actor.businessId,
          name: input.name,
          email: input.email,
          passwordHash,
          role: "member",
        })
        .returning();
      if (!user) throw new Error("User insert returned no row");
      return member(user);
    }),
  },
  support: {
    tickets: {
      create: base.support.tickets.create.use(authenticated).handler(async ({ input, context }) => {
        const [row] = await db
          .insert(supportTickets)
          .values({
            ...input,
            businessId: context.actor.businessId,
            openedByUserId: context.actor.userId,
          })
          .returning({ id: supportTickets.id });
        if (!row) throw new Error("Ticket insert returned no row");
        return getTicket(db, row.id, context.actor.businessId);
      }),
      list: base.support.tickets.list
        .use(authenticated)
        .handler(({ input, context }) => listTickets(db, input, context.actor.businessId)),
      get: base.support.tickets.get
        .use(authenticated)
        .handler(({ input, context }) => getTicket(db, input.id, context.actor.businessId)),
      close: base.support.tickets.close.use(authenticated).handler(async ({ input, context }) => {
        await db
          .update(supportTickets)
          .set({ closedAt: new Date(), closedByUserId: context.actor.userId })
          .where(
            and(
              eq(supportTickets.id, input.id),
              eq(supportTickets.businessId, context.actor.businessId),
              isNull(supportTickets.closedAt),
            ),
          );
        return getTicket(db, input.id, context.actor.businessId);
      }),
    },
  },
});

const internal = implement(identityRpc).$context<RequestContext>();
const trusted = internal.middleware(({ context, next }) => {
  requireInternal(context.headers);
  return next();
});
const internalRouter = internal.use(trusted).router({
  business: internal.business.handler(async ({ input }) => {
    const [business] = await db
      .select({ timezone: businesses.timezone })
      .from(businesses)
      .where(eq(businesses.id, input.id));
    if (!business) throw new ORPCError("NOT_FOUND", { message: "Business not found" });
    return business;
  }),
  introspect: internal.introspect.handler(({ input }) => authenticate(input.token)),
  operatorIntrospect: internal.operatorIntrospect.handler(async ({ input }) => {
    if (!(await operatorSessionValid(db, input.token)))
      throw new ORPCError("UNAUTHORIZED", { message: "Login required" });
    return { ok: true as const };
  }),
  user: internal.user.handler(async ({ input }) => {
    const [user] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, input.id), isNull(users.disabledAt)));
    if (!user) throw new ORPCError("NOT_FOUND", { message: "User not found" });
    return publicUser(user);
  }),
});

const app = createApp(sql);
mountApi(app, router);
mountApi(app, operatorRouter(db, publicOrigin, passwordWork));
mountApi(app, internalRouter, "rpc");
listen(app);
