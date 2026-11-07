import { createHash, randomBytes } from 'node:crypto';

const md5 = (value: string): string => createHash('md5').update(value).digest('hex');

/**
 * SIP digest "HA1": md5(username:realm:password). Kamailio's auth_db module compares against
 * this value, so the plain password never has to be stored.
 */
export function computeSipHa1(username: string, realm: string, password: string): string {
  return md5(`${username}:${realm}:${password}`);
}

/** Variant used by clients that put `user@domain` into the digest username. */
export function computeSipHa1b(
  username: string,
  domain: string,
  realm: string,
  password: string,
): string {
  return md5(`${username}@${domain}:${realm}:${password}`);
}

export interface SipCredentialHashes {
  sipHa1: string;
  sipHa1b: string;
}

/**
 * Globally unique SIP REGISTER username. The extension short code (`101`) stays the dialled
 * number inside one account; this value is what phones put in the digest username so two
 * businesses can both have an extension 101.
 */
export function sipUsernameFor(tenantSlug: string, extensionNumber: string): string {
  return `${tenantSlug}-${extensionNumber}`;
}

/** Computes both hashes for an extension. The realm equals the tenant SIP domain. */
export function buildSipCredentialHashes(input: {
  username: string;
  domain: string;
  password: string;
}): SipCredentialHashes {
  return {
    sipHa1: computeSipHa1(input.username, input.domain, input.password),
    sipHa1b: computeSipHa1b(input.username, input.domain, input.domain, input.password),
  };
}

/** Random SIP password, shown to the user exactly once. */
export function generateSipPassword(): string {
  return randomBytes(12).toString('base64url');
}
