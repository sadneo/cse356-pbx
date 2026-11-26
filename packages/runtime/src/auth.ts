import { argon2, randomBytes, createHash } from "node:crypto";
import { promisify } from "node:util";
import { createORPCClient, ORPCError, type NestedClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { LRUCache } from "lru-cache";
import type { ContractRouterClient } from "@orpc/contract";
import type { Actor } from "@pbx/contracts";
import type { billingRpc, identityRpc, pbxRpc, provisioningRpc } from "@pbx/contracts/api";
import { equalSecrets, OPERATOR_SESSION_COOKIE, requiredEnv, sessionToken } from "./http.ts";
import { logger } from "./log.ts";

export {
  OPERATOR_SESSION_COOKIE,
  SESSION_COOKIE,
  sessionToken,
  VIEW_TOKEN_PREFIX,
} from "./http.ts";

const derive = promisify(argon2);
const parameters = { memory: 65536, passes: 3, parallelism: 1, tagLength: 32 };

export async function hashPassword(password: string): Promise<string> {
  const nonce = randomBytes(16);
  const tag = await derive("argon2id", { ...parameters, message: password, nonce });
  return `$argon2id$v=19$m=65536,t=3,p=1$${nonce.toString("base64")}$${tag.toString("base64")}`;
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const parts = hash.split("$");
  const [, algorithm, version, settings, nonce, expectedTag] = parts;
  if (
    parts.length !== 6 ||
    algorithm !== "argon2id" ||
    version !== "v=19" ||
    settings !== "m=65536,t=3,p=1" ||
    !nonce ||
    !expectedTag
  )
    return false;
  const tag = await derive("argon2id", {
    ...parameters,
    message: password,
    nonce: Buffer.from(nonce, "base64"),
  });
  return equalSecrets(tag.toString("base64"), expectedTag);
}

export const tokenHash = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
export const sipHa1 = (username: string, realm: string, password: string): string =>
  createHash("md5").update(`${username}:${realm}:${password}`).digest("hex");

/** Checks the operator session with Identity on every call. */
export async function requireOperator(headers: Headers): Promise<void> {
  const token = sessionToken(headers, OPERATOR_SESSION_COOKIE);
  if (!token || token.length > 100)
    throw new ORPCError("UNAUTHORIZED", { message: "Login required" });
  await identityClient().operatorIntrospect({ token });
}

export const identityClient = (): ContractRouterClient<typeof identityRpc> =>
  internalClient("IDENTITY_URL");
/**
 * Billing calls that reach the payment gateway take up to 30 seconds. Lookups that sit on a
 * request path (`status`, `entitlements`) pass `billingLookupTimeout` instead.
 */
export const billingClient = (timeout = 30_000): ContractRouterClient<typeof billingRpc> =>
  internalClient("BILLING_URL", timeout);
export const billingLookupTimeout = 3000;
export const pbxClient = (): ContractRouterClient<typeof pbxRpc> => internalClient("PBX_URL");
export const provisioningClient = (): ContractRouterClient<typeof provisioningRpc> =>
  internalClient("PROVISIONING_URL");

function internalClient<T extends NestedClient<Record<never, never>>>(
  urlVariable: string,
  timeout = 3000,
): T {
  return createORPCClient<T>(
    new RPCLink({
      url: `${requiredEnv(urlVariable)}/internal/rpc`,
      headers: () => ({ authorization: `Bearer ${requiredEnv("INTERNAL_TOKEN")}` }),
      fetch: (request, init) =>
        fetch(request, {
          ...init,
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeout)]),
        }),
    }),
  );
}

/**
 * Each request's session and payment checks are calls to other services, and every call risks a
 * lost packet on the cluster network. Successful answers are reused for 10 seconds, so a logout,
 * role change, or lapse takes effect on other services within that time. Concurrent requests share
 * one lookup, and failed session lookups are not kept.
 */
const cache = { max: 10_000, ttl: 10_000 };
const sessions = new LRUCache<string, Actor>({
  ...cache,
  fetchMethod: (token) => identityClient().introspect({ token }),
});
// Only paid statuses are kept: "pending" must clear as soon as a business pays. A paid business
// never returns to "pending", so when Billing does not answer, its last known paid status stands
// for another TTL. With no known status the lookup error propagates; lru-cache's
// allowStaleOnFetchRejection would resolve undefined instead, which reads as "pending" (402).
const paidStatuses = new LRUCache<string, string>({
  ...cache,
  fetchMethod: async (businessId, known) => {
    try {
      const { status } = await billingClient(billingLookupTimeout).status({ businessId });
      return status === "pending" ? undefined : status;
    } catch (error) {
      if (known === undefined) throw error;
      logger.warn({ err: error, businessId }, "billing_status_stale");
      return known;
    }
  },
});
const billingStatus = async (businessId: string) =>
  (await paidStatuses.fetch(businessId)) ?? "pending";

export async function actor(headers: Headers, admin = false): Promise<Actor> {
  const token = sessionToken(headers);
  if (!token) throw new ORPCError("UNAUTHORIZED", { message: "Login required" });
  const result = (await sessions.fetch(token))!;
  if (admin && result.role !== "admin")
    throw new ORPCError("FORBIDDEN", { message: "Admin required" });
  return result;
}

/** Rejects businesses that have not completed their first payment; past-due businesses pass. */
export async function requirePaid(
  businessId: string,
  status: (id: string) => Promise<string> = billingStatus,
): Promise<void> {
  if ((await status(businessId)) === "pending")
    throw new ORPCError("PAYMENT_REQUIRED", {
      status: 402,
      message: "Payment setup required. An administrator must add a card under Billing.",
    });
}

export async function paidActor(headers: Headers, admin = false): Promise<Actor> {
  const result = await actor(headers, admin);
  await requirePaid(result.businessId);
  return result;
}
