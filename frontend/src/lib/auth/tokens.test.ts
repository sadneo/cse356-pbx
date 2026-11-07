import { describe, expect, it } from "vitest";
import {
  API_KEY_PREFIX,
  generateApiKey,
  generateSessionToken,
  hashApiKey,
  hashSessionToken,
} from "./tokens";

describe("session tokens", () => {
  it("generates long unique tokens", () => {
    const first = generateSessionToken();
    const second = generateSessionToken();
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThanOrEqual(43);
    expect(first).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("hashes deterministically and never returns the token itself", () => {
    const token = generateSessionToken();
    const hash = hashSessionToken(token);
    expect(hash).toBe(hashSessionToken(token));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
  });
});

describe("API keys", () => {
  it("issues a pbx_live_ secret whose hash is not the secret", () => {
    const { token, prefix } = generateApiKey();
    expect(token.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(token.startsWith(prefix)).toBe(true);
    expect(hashApiKey(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashApiKey(token)).not.toBe(token);
  });
});
