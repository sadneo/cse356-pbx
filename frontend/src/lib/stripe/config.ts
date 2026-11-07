import { getServerEnv } from "@/lib/env";
import { StripeClient } from "./client";

export interface StripeBrowserConfig {
  publishableKey: string;
  jsUrl: string;
}

/**
 * Stripe.js must load from the course gateway, not js.stripe.com, so Elements talks to the clone.
 * `/v1` on the API host becomes `/v3/` (the usual Stripe.js path) when no explicit JS URL is set.
 */
export function deriveStripeJsUrl(apiBase: string): string {
  const url = new URL(apiBase);
  if (/\/v1\/?$/i.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/v1\/?$/i, "/v3/");
  } else {
    url.pathname = `${url.pathname.replace(/\/$/, "")}/v3/`;
  }
  return url.toString();
}

export function isStripeConfigured(): boolean {
  const env = getServerEnv();
  return Boolean(
    env.STRIPE_API_BASE && env.STRIPE_SECRET_KEY && env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
  );
}

export function getStripeClient(): StripeClient | null {
  const env = getServerEnv();
  if (!env.STRIPE_API_BASE || !env.STRIPE_SECRET_KEY) return null;
  return new StripeClient({ apiBase: env.STRIPE_API_BASE, secretKey: env.STRIPE_SECRET_KEY });
}

/** Null locally when course keys are unset; the website then skips the card field. */
export function stripeBrowserConfig(): StripeBrowserConfig | null {
  const env = getServerEnv();
  if (!isStripeConfigured() || !env.STRIPE_API_BASE || !env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY) {
    return null;
  }
  return {
    publishableKey: env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
    jsUrl: env.NEXT_PUBLIC_STRIPE_JS_URL ?? deriveStripeJsUrl(env.STRIPE_API_BASE),
  };
}
