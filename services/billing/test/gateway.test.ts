import { expect, test } from "vitest";
import { paymentGateway } from "../src/gateway.ts";

test("customer creation uses the configured gateway and a stable idempotency key", async () => {
  const keys: (string | null)[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    expect(String(input)).toBe("https://stripe.test/v1/customers");
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-secret");
    keys.push(headers.get("idempotency-key"));
    const body = new URLSearchParams(String(init?.body));
    expect(body.get("metadata[businessId]")).toBe("business-id");
    return Response.json({ id: "cus_test", object: "customer" });
  };
  const gateway = paymentGateway({
    baseUrl: "https://stripe.test",
    secretKey: "test-secret",
    fetch,
  });
  expect((await gateway.createCustomer("business-id")).id).toBe("cus_test");
  await gateway.createCustomer("business-id");
  expect(keys).toEqual(["business:business-id:customer", "business:business-id:customer"]);
});

test("customer retrieval checks for deleted customers", async () => {
  const gateway = paymentGateway({
    baseUrl: "https://stripe.test",
    secretKey: "test-secret",
    fetch: async () => Response.json({ id: "cus_deleted", object: "customer", deleted: true }),
  });
  await expect(gateway.retrieveCustomer("cus_deleted")).rejects.toMatchObject({ status: 502 });
});

test("gateway authentication errors are sanitized", async () => {
  const gateway = paymentGateway({
    baseUrl: "https://stripe.test",
    secretKey: "test-secret",
    fetch: async () =>
      Response.json(
        { error: { type: "invalid_request_error", message: "Invalid API Key: test-secret" } },
        { status: 401 },
      ),
  });
  await expect(gateway.retrieveCustomer("cus_test")).rejects.toMatchObject({
    status: 502,
    message: "Payment gateway request failed",
  });
});

test("gateway configuration requires an HTTPS origin", () => {
  for (const baseUrl of [
    "http://stripe.test",
    "https://stripe.test/v1",
    "https://user:pass@stripe.test",
  ])
    expect(() => paymentGateway({ baseUrl, secretKey: "test-secret" })).toThrow("HTTPS origin");
});
