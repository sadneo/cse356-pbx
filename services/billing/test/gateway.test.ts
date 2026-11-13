import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createGateway, GatewayError, paymentGateway, type Gateway } from "../src/gateway.ts";

type Request = { method: string; url: URL; headers: IncomingHttpHeaders; body: URLSearchParams };
const customer = { id: "cus_1", metadata: { business_id: "business&one" } };
const setup = {
  id: "seti_1",
  customer: "cus_1",
  status: "succeeded",
  usage: "off_session",
  payment_method: "pm_1",
  client_secret: "seti_private",
};
const payment = {
  id: "pi_1",
  customer: "cus_1",
  amount: 909,
  currency: "usd",
  payment_method: "pm_1",
  metadata: { invoice_id: "invoice&one" },
  status: "requires_confirmation",
  client_secret: "pi_private",
};
const invoice = {
  id: "invoice&one",
  gateway_customer_id: "cus_1",
  payment_method_id: "pm_1",
  total_cents: 909,
};
const requests: Request[] = [];
let respond: (request: Request, response: ServerResponse) => void;
let server: ReturnType<typeof createServer>;
let origin: string;
let gateway: Gateway;

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

beforeEach(async () => {
  requests.length = 0;
  respond = (_request, response) => json(response, payment);
  server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const received = {
      method: request.method!,
      url: new URL(request.url!, "http://localhost"),
      headers: request.headers,
      body: new URLSearchParams(body),
    };
    requests.push(received);
    respond(received, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  origin = `http://127.0.0.1:${address.port}`;
  gateway = createGateway(origin, "sk_fixture_private");
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

test.each(["cus_1", { id: "cus_1", object: "customer" }])(
  "collection normalizes the customer reference at the gateway boundary: %j",
  async (reference) => {
    respond = (_request, response) =>
      json(response, { ...payment, customer: reference, amount_received: 0 });
    const adapter = paymentGateway({ baseUrl: origin, secretKey: "sk_fixture_private" });
    expect(await adapter.retrievePaymentIntent("pi_1")).toEqual({
      id: "pi_1",
      customer: "cus_1",
      amount: 909,
      amount_received: 0,
      currency: "usd",
      status: "requires_confirmation",
    });
  },
);

test.each([null, "", {}, { id: 12 }, { id: "" }])(
  "collection rejects malformed customer references without leaking upstream data: %j",
  async (reference) => {
    respond = (_request, response) =>
      json(response, { ...payment, customer: reference, amount_received: 0 });
    const adapter = paymentGateway({ baseUrl: origin, secretKey: "sk_fixture_private" });
    await expect(adapter.retrievePaymentIntent("pi_1")).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message: "Payment gateway request failed",
    });
  },
);

test.each(["pi_1", { id: "pi_1", object: "payment_intent" }])(
  "refunds normalize their payment reference at the gateway boundary: %j",
  async (reference) => {
    const refund = {
      id: "re_1",
      payment_intent: reference,
      amount: 100,
      currency: "usd",
      status: "succeeded",
      metadata: { purchaseId: "purchase-1" },
    };
    respond = (request, response) =>
      json(response, request.method === "GET" ? { data: [refund], has_more: false } : refund);
    const adapter = paymentGateway({ baseUrl: origin, secretKey: "sk_fixture_private" });
    expect(await adapter.createRefund("pi_1", "purchase-1", "100")).toEqual({
      ...refund,
      payment_intent: "pi_1",
    });
    expect(await adapter.findRefund("pi_1", "purchase-1")).toEqual({
      ...refund,
      payment_intent: "pi_1",
    });
  },
);

test.each([{ currency: "eur" }, { amount: -1 }, { amount: 100.5 }, { amount_received: "909" }])(
  "collection rejects invalid currency or amount fields: %j",
  async (invalid) => {
    respond = (_request, response) =>
      json(response, { ...payment, amount_received: 0, ...invalid });
    const adapter = paymentGateway({ baseUrl: origin, secretKey: "sk_fixture_private" });
    await expect(adapter.retrievePaymentIntent("pi_1")).rejects.toMatchObject({
      code: "BAD_GATEWAY",
    });
  },
);

test("customer and setup creation encode business metadata and prepare only off-session cards", async () => {
  respond = (request, response) =>
    json(response, request.url.pathname === "/v1/customers" ? customer : setup);
  expect(await gateway.createCustomer("business&one")).toEqual(customer);
  expect(await gateway.createSetup("cus_1")).toEqual(setup);
  expect(requests.map((request) => [request.method, request.url.pathname])).toEqual([
    ["POST", "/v1/customers"],
    ["POST", "/v1/setup_intents"],
  ]);
  expect(Object.fromEntries(requests[0]!.body)).toEqual({
    "metadata[business_id]": "business&one",
  });
  expect(requests[0]!.headers["idempotency-key"]).toBe("customer-business&one");
  expect(Object.fromEntries(requests[1]!.body)).toEqual({
    customer: "cus_1",
    usage: "off_session",
    "payment_method_types[0]": "card",
  });
  expect(requests[0]!.headers.authorization).toBe("Bearer sk_fixture_private");
  expect(
    requests.every((request) => request.headers["x-stripe-client-telemetry"] === undefined),
  ).toBe(true);
});

test("frozen whole cents create an unconfirmed intent; only separate confirmation can charge", async () => {
  expect(await gateway.createPayment(invoice)).toEqual(payment);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url.pathname).toBe("/v1/payment_intents");
  expect(Object.fromEntries(requests[0]!.body)).toEqual({
    amount: "909",
    currency: "usd",
    customer: "cus_1",
    payment_method: "pm_1",
    capture_method: "automatic",
    confirm: "false",
    "payment_method_types[0]": "card",
    "metadata[invoice_id]": "invoice&one",
  });
  expect(requests[0]!.headers["idempotency-key"]).toBe("invoice-invoice&one-create");
  expect(await gateway.confirmPayment("pi_1", "invoice&one")).toBeUndefined();
  expect(requests[1]!.url.pathname).toBe("/v1/payment_intents/pi_1/confirm");
  expect(Object.fromEntries(requests[1]!.body)).toEqual({ off_session: "true" });
  expect(requests[1]!.headers["idempotency-key"]).toBe("invoice-invoice&one-confirm");
  expect(await gateway.cancelPayment("pi_1")).toBeUndefined();
  expect(requests[2]!.url.pathname).toBe("/v1/payment_intents/pi_1/cancel");
});

test("retrieval validates setup, method and payment without leaking SDK response internals", async () => {
  respond = (request, response) =>
    json(
      response,
      request.url.pathname.includes("setup_intents")
        ? setup
        : request.url.pathname.includes("payment_methods")
          ? { id: "pm_1", customer: "cus_1", card: {} }
          : {
              ...payment,
              last_payment_error: { code: "authentication_required", message: "private" },
            },
    );
  expect(await gateway.getSetup("seti_1")).toEqual(setup);
  expect(await gateway.getMethod("pm_1")).toEqual({
    id: "pm_1",
    customer: "cus_1",
    fingerprint: null,
  });
  expect(await gateway.getPayment("pi_1")).toEqual({
    ...payment,
    last_payment_error: { code: "authentication_required" },
  });
  expect(requests.map((request) => [request.method, request.url.pathname])).toEqual([
    ["GET", "/v1/setup_intents/seti_1"],
    ["GET", "/v1/payment_methods/pm_1"],
    ["GET", "/v1/payment_intents/pi_1"],
  ]);
});

test.each([
  "pm_1",
  {
    id: "pm_1",
    object: "payment_method",
    customer: "cus_1",
    type: "card",
    card: { brand: "visa", last4: "0341", exp_month: 12, exp_year: 2030 },
  },
])(
  "failed off-session GET preserves the attempted card when the intent clears it: %j",
  async (attemptedMethod) => {
    respond = (_request, response) =>
      json(response, {
        ...payment,
        status: "requires_payment_method",
        payment_method: null,
        last_payment_error: {
          type: "card_error",
          code: "card_declined",
          decline_code: "generic_decline",
          message: "Private upstream decline details",
          payment_method: attemptedMethod,
        },
      });
    expect(await gateway.getPayment("pi_1")).toEqual({
      ...payment,
      status: "requires_payment_method",
      payment_method: null,
      last_payment_error: { code: "card_declined", payment_method: "pm_1" },
    });
  },
);

test.each([{}, { id: "" }, { id: 12 }, null, 12, ""])(
  "rejects a present decline payment method without a valid ID: %j",
  async (attemptedMethod) => {
    respond = (_request, response) =>
      json(response, {
        ...payment,
        payment_method: null,
        last_payment_error: { code: "card_declined", payment_method: attemptedMethod },
      });
    await expect(gateway.getPayment("pi_1")).rejects.toBeInstanceOf(GatewayError);
  },
);

test.each([
  ["customer", { ...customer, metadata: { business_id: "other" } }],
  ["setup", { ...setup, customer: "cus_other" }],
  ["setup", { ...setup, usage: "on_session" }],
  ["payment", { ...payment, customer: "cus_other" }],
  ["payment", { ...payment, amount: 908 }],
  ["payment", { ...payment, currency: "eur" }],
  ["payment", { ...payment, payment_method: "pm_other" }],
  ["payment", { ...payment, metadata: { invoice_id: "other" } }],
] as const)(
  "%s creation rejects a response inconsistent with the frozen request",
  async (kind, body) => {
    respond = (_request, response) => json(response, body);
    await expect(
      kind === "customer"
        ? gateway.createCustomer("business&one")
        : kind === "setup"
          ? gateway.createSetup("cus_1")
          : gateway.createPayment(invoice),
    ).rejects.toBeInstanceOf(GatewayError);
  },
);

test("an explicit conflict retry preserves a snapshot of the invoice input", async () => {
  const input = { ...invoice };
  respond = (_request, response) => {
    input.total_cents = 123;
    json(
      response,
      requests.length === 1
        ? { error: { type: "invalid_request_error", code: "idempotency_key_in_use" } }
        : payment,
      requests.length === 1 ? 409 : 200,
    );
  };
  await expect(gateway.createPayment(input)).resolves.toEqual(payment);
  expect(requests.map((request) => request.body.get("amount"))).toEqual(["909", "909"]);
});

test.each([90.9, -1, Infinity, NaN, 9007199254740992])(
  "rejects invalid native integer cents %s before HTTP",
  async (amount) => {
    await expect(gateway.createPayment({ ...invoice, total_cents: amount })).rejects.toBeInstanceOf(
      GatewayError,
    );
    expect(requests).toHaveLength(0);
  },
);

test("nullable setup/payment references and unclassified decline errors retain their meaning", async () => {
  respond = (request, response) =>
    json(
      response,
      request.url.pathname.includes("setup_intents")
        ? { ...setup, payment_method: null, client_secret: null }
        : request.url.pathname.includes("payment_methods")
          ? { id: "pm_1", customer: null, card: { fingerprint: "fp_1" } }
          : { ...payment, payment_method: null, client_secret: null, last_payment_error: {} },
    );
  expect(await gateway.getSetup("seti_1")).toMatchObject({
    payment_method: null,
    client_secret: null,
  });
  expect(await gateway.getMethod("pm_1")).toEqual({
    id: "pm_1",
    customer: null,
    fingerprint: "fp_1",
  });
  expect(await gateway.getPayment("pi_1")).toMatchObject({
    payment_method: null,
    client_secret: null,
    last_payment_error: {},
  });
});

test("a GET idempotency conflict is not retried by the POST-only retry policy", async () => {
  respond = (_request, response) =>
    json(
      response,
      { error: { type: "invalid_request_error", code: "idempotency_key_in_use" } },
      409,
    );
  await expect(gateway.getPayment("pi_1")).rejects.toBeInstanceOf(GatewayError);
  expect(requests).toHaveLength(1);
});

test("only explicit idempotency-in-use POST errors retry at 500ms, keeping parameters and key", async () => {
  const arrivals: number[] = [];
  respond = (_request, response) => {
    arrivals.push(Date.now());
    json(
      response,
      requests.length < 4
        ? {
            error: {
              type: "invalid_request_error",
              code: "idempotency_key_in_use",
              message: "private",
            },
          }
        : payment,
      requests.length < 4 ? 409 : 200,
    );
  };
  await expect(gateway.createPayment(invoice)).resolves.toEqual(payment);
  for (let attempt = 1; attempt <= 3; attempt++)
    expect(arrivals[attempt]! - arrivals[attempt - 1]!).toBeGreaterThanOrEqual(490);
  expect(requests).toHaveLength(4);
  expect(new Set(requests.map((request) => request.body.toString())).size).toBe(1);
  expect(
    requests.every(
      (request) => request.headers["idempotency-key"] === "invoice-invoice&one-create",
    ),
  ).toBe(true);
});

test("exhausted explicit idempotency conflicts stop after three retries", async () => {
  respond = (_request, response) =>
    json(
      response,
      { error: { type: "invalid_request_error", code: "idempotency_key_in_use" } },
      409,
    );
  await expect(gateway.createPayment(invoice)).rejects.toMatchObject({
    name: "GatewayError",
    retryable: true,
  });
  expect(requests).toHaveLength(4);
});

test.each([
  [500, "api_error", undefined, true],
  [429, "rate_limit_error", undefined, true],
  [409, "invalid_request_error", "other_conflict", true],
  [400, "invalid_request_error", "idempotency_key_in_use", false],
  [402, "card_error", "card_declined", false],
] as const)(
  "HTTP %s/%s/%s is sanitized and never blindly replayed",
  async (status, type, code, retryable) => {
    respond = (_request, response) =>
      json(
        response,
        {
          error: { type, code, message: "sk_fixture_private pi_private", payment_intent: payment },
        },
        status,
      );
    const error = await gateway.confirmPayment("pi_1", invoice.id).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ retryable });
    expect(String(error)).not.toMatch(/sk_fixture_private|pi_private/);
    expect(JSON.stringify(error)).not.toMatch(/sk_fixture_private|pi_private/);
    expect(error).not.toHaveProperty("cause");
    expect(requests).toHaveLength(1);
  },
);

test("socket loss does not replay a POST even with the SDK's connection-reset retry exception", async () => {
  respond = (_request, response) => response.destroy();
  await expect(gateway.createPayment(invoice)).rejects.toMatchObject({
    name: "GatewayError",
    retryable: true,
  });
  expect(requests).toHaveLength(1);
});

test("a stalled response times out at four seconds without replaying the POST", async () => {
  respond = () => {};
  const started = Date.now();
  await expect(gateway.createPayment(invoice)).rejects.toMatchObject({
    name: "GatewayError",
    retryable: true,
  });
  expect(Date.now() - started).toBeGreaterThanOrEqual(3900);
  expect(Date.now() - started).toBeLessThan(6000);
  expect(requests).toHaveLength(1);
});

test.each([
  ["getSetup", { ...setup, usage: undefined }],
  ["getSetup", { ...setup, customer: { id: "cus_1" } }],
  ["getMethod", { id: "pm_1", customer: 1 }],
  ["getPayment", { ...payment, amount: "909" }],
  ["getPayment", { ...payment, amount: 90.9 }],
  ["getPayment", { ...payment, amount: -1 }],
  ["getPayment", { ...payment, metadata: { invoice_id: 12 } }],
  ["getPayment", { ...payment, payment_method: undefined }],
  ["getPayment", { ...payment, last_payment_error: { code: 1 } }],
  ["getPayment", { ...payment, id: "wrong_id" }],
] as const)("%s rejects malformed or mismatched gateway data", async (method, body) => {
  respond = (_request, response) => json(response, body);
  await expect(
    gateway[method](method === "getSetup" ? "seti_1" : method === "getMethod" ? "pm_1" : "pi_1"),
  ).rejects.toBeInstanceOf(GatewayError);
});

test("customer lookup scans every page for exact metadata rather than returning an early match", async () => {
  respond = (request, response) =>
    json(response, {
      object: "list",
      data: request.url.searchParams.has("starting_after")
        ? [customer]
        : [{ id: "cus_other", metadata: { business_id: "business" } }],
      has_more: !request.url.searchParams.has("starting_after"),
    });
  expect(await gateway.findCustomer("business&one")).toEqual(customer);
  expect(requests[0]!.url.pathname).toBe("/v1/customers");
  expect(requests[1]!.url.searchParams.get("starting_after")).toBe("cus_other");
  expect(requests.every((request) => request.method === "GET")).toBe(true);
});

test("payment lookup filters customer on every page and matches exact invoice metadata", async () => {
  respond = (request, response) =>
    json(response, {
      object: "list",
      data: request.url.searchParams.has("starting_after")
        ? [payment]
        : [{ ...payment, id: "pi_other", metadata: { invoice_id: "invoice" } }],
      has_more: !request.url.searchParams.has("starting_after"),
    });
  expect(await gateway.findPayment("cus_1", "invoice&one")).toEqual(payment);
  expect(requests).toHaveLength(2);
  expect(requests.every((request) => request.url.searchParams.get("customer") === "cus_1")).toBe(
    true,
  );
  expect(requests[1]!.url.searchParams.get("starting_after")).toBe("pi_other");
});

test.each(["customer", "payment"] as const)(
  "%s lookup rejects duplicate matches across pages",
  async (kind) => {
    respond = (request, response) => {
      const second = request.url.searchParams.has("starting_after");
      json(response, {
        object: "list",
        has_more: !second,
        data: [{ ...(kind === "customer" ? customer : payment), id: second ? "second" : "first" }],
      });
    };
    await expect(
      kind === "customer"
        ? gateway.findCustomer("business&one")
        : gateway.findPayment("cus_1", "invoice&one"),
    ).rejects.toBeInstanceOf(GatewayError);
  },
);

test("payment lookup rejects wrong-customer matches even if the gateway ignored its customer filter", async () => {
  respond = (_request, response) =>
    json(response, {
      object: "list",
      has_more: false,
      data: [{ ...payment, customer: "cus_other" }],
    });
  await expect(gateway.findPayment("cus_1", "invoice&one")).rejects.toBeInstanceOf(GatewayError);
});

test.each([
  { data: [], has_more: "false" },
  { data: [], has_more: true },
  { data: null, has_more: false },
  { data: [{ id: "cus_1" }], has_more: false },
  { data: [customer], has_more: true },
])("malformed/nonadvancing list pages fail closed: %j", async (body) => {
  respond = (_request, response) => json(response, body);
  await expect(gateway.findCustomer("business&one")).rejects.toBeInstanceOf(GatewayError);
  expect(requests.length).toBeLessThanOrEqual(2);
});

test("empty lookups return null, not an invented remote object", async () => {
  respond = (_request, response) => json(response, { object: "list", has_more: false, data: [] });
  expect(await gateway.findCustomer("absent")).toBeNull();
  expect(await gateway.findPayment("cus_1", "absent")).toBeNull();
});

test("browser and resumer calls on one adapter share two slots, including paginated lookups", async () => {
  let active = 0;
  let maximum = 0;
  respond = (request, response) => {
    active++;
    maximum = Math.max(maximum, active);
    setTimeout(() => {
      active--;
      json(
        response,
        request.url.pathname === "/v1/customers" ? { data: [customer], has_more: false } : payment,
      );
    }, 10);
  };
  await Promise.all([
    gateway.findCustomer("business&one"),
    gateway.findCustomer("business&one"),
    gateway.getPayment("pi_1"),
    gateway.createPayment(invoice),
    gateway.getPayment("pi_1"),
  ]);
  expect(maximum).toBe(2);
  expect(requests).toHaveLength(5);
});

test.each([
  "http://gateway.example",
  "http://127.evil.test",
  "http://127.0.0.1.nip.io",
  "ftp://gateway.example",
  "https://user:password@gateway.example",
  "https://@gateway.example",
  "https://gateway.example/v1",
  "https://gateway.example/v1/..",
  " https://gateway.example",
  "https://gateway.example?token=private",
  "https://gateway.example#fragment",
  "not a url",
])("rejects unsafe gateway origin %s", (url) => {
  expect(() => createGateway(url, "sk_fixture_private")).toThrow(GatewayError);
});

test.each([
  "https://gateway.example",
  "https://gateway.example/",
  "http://localhost:1234",
  "http://127.0.0.2:1234",
  "http://[::1]:1234",
])("accepts HTTPS or loopback-only HTTP origin %s", (url) => {
  expect(() => createGateway(url, "sk_fixture_private")).not.toThrow();
});

test.each(["repeated", "duplicate match", "empty"])(
  "refund lookup rejects a %s page without continuing the scan",
  async (kind) => {
    const refund = {
      id: "re_repeat",
      payment_intent: "pi_1",
      amount: 100,
      currency: "usd",
      status: "succeeded",
      metadata: { purchaseId: kind === "duplicate match" ? "wanted" : "another" },
    };
    respond = (_request, response) => {
      if (requests.length > 2)
        return json(
          response,
          { error: { message: "Request cap", type: "invalid_request_error" } },
          400,
        );
      json(response, { data: kind === "empty" ? [] : [refund], has_more: true });
    };
    const adapter = paymentGateway({ baseUrl: origin, secretKey: "sk_fixture_private" });
    await expect(adapter.findRefund("pi_1", "wanted")).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message: "Payment gateway request failed",
    });
    expect(requests).toHaveLength(kind === "empty" ? 1 : 2);
  },
);

test("refund lookup finds a purchase on a later page", async () => {
  const refund = {
    id: "re_wanted",
    payment_intent: "pi_1",
    amount: 100,
    currency: "usd",
    status: "succeeded",
    metadata: { purchaseId: "wanted" },
  };
  respond = (request, response) =>
    json(
      response,
      request.url.searchParams.has("starting_after")
        ? { data: [refund], has_more: false }
        : {
            data: [{ ...refund, id: "re_other", metadata: { purchaseId: "another" } }],
            has_more: true,
          },
    );
  const adapter = paymentGateway({ baseUrl: origin, secretKey: "sk_fixture_private" });
  expect(await adapter.findRefund("pi_1", "wanted")).toEqual(refund);
  expect(requests[1]!.url.searchParams.get("starting_after")).toBe("re_other");
});
