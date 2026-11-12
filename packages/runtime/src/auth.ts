import { argon2, randomBytes, createHash } from "node:crypto";
import { promisify } from "node:util";
import { createORPCClient, ORPCError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ContractRouterClient } from "@orpc/contract";
import type { Actor } from "@pbx/contracts";
import type { identityRpc, billingRpc } from "@pbx/contracts/api";
import { parse as parseCookie } from "hono/utils/cookie";
import { equalSecrets, requiredEnv } from "./http.ts";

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

export const SESSION_COOKIE = "pbx_session";

export function sessionToken(headers: Headers): string {
  const authorization = headers.get("authorization");
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7);
  return parseCookie(headers.get("cookie") ?? "", SESSION_COOKIE)[SESSION_COOKIE] ?? "";
}

function internalLink(url: string, timeout: number) {
  return new RPCLink({
    url: `${url}/internal/rpc`,
    headers: () => ({ authorization: `Bearer ${requiredEnv("INTERNAL_TOKEN")}` }),
    fetch: (request, init) =>
      fetch(request, {
        ...init,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeout)]),
      }),
  });
}

export function identityClient(): ContractRouterClient<typeof identityRpc> {
  return createORPCClient(internalLink(requiredEnv("IDENTITY_URL"), 3000));
}

export function billingClient(): ContractRouterClient<typeof billingRpc> {
  return createORPCClient(internalLink(requiredEnv("BILLING_URL"), 30_000));
}

export async function actor(headers: Headers, admin = false): Promise<Actor> {
  const token = sessionToken(headers);
  if (!token) throw new ORPCError("UNAUTHORIZED", { message: "Login required" });
  const result = await identityClient().introspect({ token });
  if (admin && result.role !== "admin")
    throw new ORPCError("FORBIDDEN", { message: "Admin required" });
  return result;
}
