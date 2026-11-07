"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq, getDatabase, hashPassword, memberships, users, verifyPassword } from "@pbx/db";
import { type ActionState, fail, invalid, succeed } from "@/lib/action-state";
import { canManage, getAuth, requireTenantAuth, requireUser } from "@/lib/auth/guard";
import { createRateLimiter } from "@/lib/auth/rate-limit";
import { createSession, destroySession, setSessionTenant } from "@/lib/auth/session";
import { getServerEnv } from "@/lib/env";
import { createTenantForUser } from "@/lib/tenants";
import { ServiceError } from "@/lib/v1/errors";
import { signupAccount } from "@/lib/v1/services/accounts";
import { ensureStripeCustomer, savePaymentMethod } from "@/lib/v1/services/billing";
import {
  businessNameSchema,
  emailSchema,
  formString,
  passwordSchema,
  personNameSchema,
  timezoneSchema,
  uuidSchema,
} from "@/lib/validation";
import { z } from "zod";

// Ten attempts per quarter of an hour per address and per client; see `createRateLimiter`.
const loginLimiter = createRateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
const registerLimiter = createRateLimiter({ max: 10, windowMs: 60 * 60 * 1000 });

/**
 * Hash that unknown email addresses are verified against, so a login attempt takes about the
 * same time whether or not the account exists.
 */
let dummyHash: Promise<string> | undefined;

async function clientAddress(): Promise<string> {
  const forwarded = (await headers()).get("x-forwarded-for");
  // Only the first hop is the client; later hops are proxies. Behind no proxy this header is
  // client-controlled, which is why logins are also limited per email address.
  return forwarded?.split(",")[0]?.trim() || "unknown";
}

export async function loginAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = z
    .object({ email: emailSchema, password: z.string().min(1, "Enter your password").max(200) })
    .safeParse({
      email: formString(formData, "email"),
      password: formString(formData, "password"),
    });
  if (!parsed.success) return invalid(parsed.error);

  const { email, password } = parsed.data;
  const address = await clientAddress();
  const blocked = [loginLimiter.hit(`ip:${address}`), loginLimiter.hit(`email:${email}`)].find(
    (result) => !result.allowed,
  );
  if (blocked) {
    return fail(
      `Too many attempts. Try again in ${Math.ceil(blocked.retryAfterSec / 60)} minute(s).`,
    );
  }

  const db = getDatabase();
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  dummyHash ??= hashPassword("not-a-real-password");
  const valid = await verifyPassword(password, user?.passwordHash ?? (await dummyHash));
  if (!user || !valid) return fail("Email or password is incorrect.");

  loginLimiter.reset(`email:${email}`);
  const [membership] = await db
    .select({ tenantId: memberships.tenantId })
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .limit(1);
  await createSession(user.id, membership?.tenantId ?? null);
  redirect("/dashboard");
}

const registerSchema = z.object({
  name: personNameSchema,
  email: emailSchema,
  password: passwordSchema,
  businessName: businessNameSchema,
  timezone: timezoneSchema,
});

export async function registerAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!getServerEnv().ALLOW_REGISTRATION) return fail("Sign-up is disabled on this server.");

  const parsed = registerSchema.safeParse({
    name: formString(formData, "name"),
    email: formString(formData, "email"),
    password: formString(formData, "password"),
    businessName: formString(formData, "businessName"),
    timezone: formString(formData, "timezone"),
  });
  if (!parsed.success) return invalid(parsed.error);

  const limit = registerLimiter.hit(`ip:${await clientAddress()}`);
  if (!limit.allowed) return fail("Too many sign-ups from this address. Try again later.");

  try {
    const created = await signupAccount(parsed.data);
    await createSession(created.user.id, created.account.id);
    if (created.setupIntentClientSecret) {
      return succeed("Enter your card to finish sign-up.", {
        setupIntentClientSecret: created.setupIntentClientSecret,
      });
    }
  } catch (error) {
    if (error instanceof ServiceError) return fail(error.message, error.fields);
    throw error;
  }
  redirect("/dashboard");
}

/** Called after Stripe.js confirmCardSetup. The card number never reaches this action. */
export async function attachCardAction(setupIntentId: string): Promise<ActionState> {
  const auth = await requireTenantAuth();
  if (!canManage(auth.role)) return fail("Only owners and admins can change this.");
  try {
    await savePaymentMethod(auth.tenant.id, setupIntentId);
  } catch (error) {
    if (error instanceof ServiceError) return fail(error.message, error.fields);
    throw error;
  }
  return succeed("Card saved.");
}

const businessSchema = z.object({ name: businessNameSchema, timezone: timezoneSchema });

/** Creates a business for a logged-in user (first login, or "add another business" in settings). */
export async function createBusinessAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const auth = await requireUser();
  const parsed = businessSchema.safeParse({
    name: formString(formData, "name"),
    timezone: formString(formData, "timezone"),
  });
  if (!parsed.success) return invalid(parsed.error);

  const tenant = await createTenantForUser(getDatabase(), {
    userId: auth.user.id,
    name: parsed.data.name,
    timezone: parsed.data.timezone,
  });
  await setSessionTenant(auth.sessionId, tenant.id);
  await ensureStripeCustomer(tenant.id, auth.user.email, parsed.data.name);
  redirect("/dashboard");
}

export async function logoutAction(): Promise<void> {
  await destroySession();
  redirect("/login");
}

/** Switches the business shown in the dashboard; only businesses the user belongs to are allowed. */
export async function switchBusinessAction(formData: FormData): Promise<void> {
  const auth = await getAuth();
  if (!auth) redirect("/login");
  const tenantId = uuidSchema.safeParse(formString(formData, "tenantId"));
  if (tenantId.success && auth.tenants.some((entry) => entry.tenant.id === tenantId.data)) {
    await setSessionTenant(auth.sessionId, tenantId.data);
  }
  redirect("/dashboard");
}
