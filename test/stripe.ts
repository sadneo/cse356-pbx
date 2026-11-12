import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

export function stripeFixture() {
  const customers = new Map<string, { id: string; object: string }>();
  const setups = new Map<
    string,
    {
      id: string;
      object: string;
      customer: string;
      status: string;
      payment_method: string | null;
      client_secret: string;
    }
  >();
  const methods = new Map<
    string,
    {
      id: string;
      object: string;
      customer: string;
      type: string;
      card: { brand: string; last4: string; exp_month: number; exp_year: number };
    }
  >();
  const idempotency = new Map<string, unknown>();
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.headers.authorization !== "Bearer integration-only-stripe-key") {
      response.writeHead(401).end(JSON.stringify({ error: { message: "Invalid key" } }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const params = new URLSearchParams(Buffer.concat(chunks).toString());
    const key = String(request.headers["idempotency-key"]);
    let result: unknown;
    if (request.method === "POST" && idempotency.has(key)) result = idempotency.get(key);
    else if (request.method === "POST" && request.url === "/v1/customers") {
      const customer = { id: `cus_${randomUUID()}`, object: "customer" };
      customers.set(customer.id, customer);
      result = customer;
    } else if (request.method === "POST" && request.url === "/v1/setup_intents") {
      const customer = params.get("customer");
      if (
        customer &&
        customers.has(customer) &&
        params.get("usage") === "off_session" &&
        params.get("payment_method_types[0]") === "card"
      ) {
        const id = `seti_${randomUUID().replaceAll("-", "")}`;
        const setup = {
          id,
          object: "setup_intent",
          customer,
          status: "requires_payment_method",
          payment_method: null,
          client_secret: `${id}_secret_test`,
        };
        setups.set(id, setup);
        result = setup;
      }
    } else if (request.method === "GET") {
      const id = request.url?.split("/").at(-1) ?? "";
      if (request.url?.startsWith("/v1/setup_intents/")) result = setups.get(id);
      if (request.url?.startsWith("/v1/payment_methods/")) result = methods.get(id);
    }
    if (!result) {
      response
        .writeHead(400)
        .end(JSON.stringify({ error: { message: "Invalid fixture request" } }));
      return;
    }
    if (request.method === "POST") idempotency.set(key, result);
    response.end(JSON.stringify(result));
  });
  return {
    server,
    customers,
    setups,
    methods,
    confirm(setupId: string, last4 = "4242") {
      const setup = setups.get(setupId);
      if (!setup) throw new Error("Unknown test setup");
      const method = {
        id: `pm_${randomUUID()}`,
        object: "payment_method",
        customer: setup.customer,
        type: "card",
        card: { brand: "visa", last4, exp_month: 12, exp_year: 2030 },
      };
      methods.set(method.id, method);
      setup.status = "succeeded";
      setup.payment_method = method.id;
      return method;
    },
  };
}
