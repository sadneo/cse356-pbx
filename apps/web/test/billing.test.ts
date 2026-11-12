import assert from "node:assert/strict";
import { test } from "vitest";
import { completeSetup } from "../src/client/billing-flow.ts";
import { gatewayConfig } from "../src/config.ts";

test("authentication is followed by server reconciliation, not browser activation", async () => {
  let reconciliations = 0;
  const result = await completeSetup(
    {
      confirmCardPayment: async (secret, data) => {
        assert.equal(secret, "payment-secret");
        assert.deepEqual(data, { payment_method: "pm_test" });
        return {};
      },
    },
    "seti_test",
    async ({ id }) => {
      assert.equal(id, "seti_test");
      reconciliations++;
      return reconciliations === 1
        ? {
            status: "pending",
            nextAction: {
              type: "authenticate",
              clientSecret: "payment-secret",
              paymentMethodId: "pm_test",
            },
          }
        : { status: "pending" };
    },
  );
  assert.equal(result.status, "pending");
  assert.equal(reconciliations, 2);
});

test("new-card and pending outcomes do not trigger authentication or retry loops", async () => {
  for (const nextAction of [undefined, { type: "new_card" as const }]) {
    const result = await completeSetup(
      { confirmCardPayment: async () => assert.fail("Unexpected authentication") },
      "seti_test",
      async () => ({ status: "pending", ...(nextAction ? { nextAction } : {}) }),
    );
    assert.equal(result.status, "pending");
    assert.deepEqual(result.nextAction, nextAction);
  }
});

test("authentication errors remain recoverable and do not claim success", async () => {
  await assert.rejects(
    completeSetup(
      { confirmCardPayment: async () => ({ error: { message: "Authentication canceled" } }) },
      "seti_test",
      async () => ({
        status: "pending",
        nextAction: { type: "authenticate", clientSecret: "secret", paymentMethodId: "pm_test" },
      }),
    ),
    /Authentication canceled/,
  );
});

test("CSP allows the configured script, iframe, and API origins without exposing secrets", () => {
  const config = gatewayConfig({
    STRIPE_JS_URL: "https://js.gateway.example/v3/",
    STRIPE_API_URL: "https://api.gateway.example/v1",
    STRIPE_SECRET_KEY: "must-not-be-public",
  });
  assert.deepEqual(config.publicConfig, { stripeJsUrl: "https://js.gateway.example/v3/" });
  const csp = config.csp("'self' 'nonce-test'");
  assert.match(csp, /script-src 'self' https:\/\/js.gateway.example;/);
  assert.match(csp, /style-src 'self' 'nonce-test';/);
  assert.match(csp, /frame-src 'self' https:\/\/js.gateway.example https:\/\/api.gateway.example;/);
  assert.match(
    csp,
    /connect-src 'self' wss: ws: https:\/\/js.gateway.example https:\/\/api.gateway.example;/,
  );
  assert.ok(!csp.includes("must-not-be-public"));
  assert.ok(!csp.includes("unsafe-eval"));
  assert.ok(!csp.includes("unsafe-inline"));
  assert.throws(() => gatewayConfig({ STRIPE_JS_URL: "javascript:alert(1)" }), /HTTP/);
});
