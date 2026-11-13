import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

export function stripeFixture() {
  const customers = new Map<
    string,
    { id: string; object: string; metadata: Record<string, string> }
  >();
  const setups = new Map<
    string,
    {
      id: string;
      object: string;
      customer: string;
      status: string;
      payment_method: string | null;
      client_secret: string;
      usage: string;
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
  const payments = new Map<
    string,
    {
      id: string;
      object: string;
      customer: string;
      payment_method: string;
      amount: number;
      currency: string;
      amount_received: number;
      metadata: Record<string, string>;
      client_secret: string;
      status: string;
    }
  >();
  const declinedMethods = new Set<string>();
  const processingMethods = new Set<string>();
  const actionMethods = new Set<string>();
  const faults = { dropConfirmationResponses: false, dropRefundResponses: false };
  const refunds = new Map<
    string,
    {
      id: string;
      object: string;
      payment_intent: string;
      amount: number;
      currency: string;
      status: string;
      metadata: { purchaseId: string };
    }
  >();
  const charged = new Set<string>();
  const idempotency = new Map<string, { body: unknown; status: number }>();
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.headers.authorization !== "Bearer integration-only-stripe-key") {
      response.writeHead(401).end(JSON.stringify({ error: { message: "Invalid key" } }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const params = new URLSearchParams(Buffer.concat(chunks).toString());
    const key = request.headers["idempotency-key"]?.toString();
    let result: unknown;
    let status = 200;
    if (request.method === "POST" && key && idempotency.has(key)) {
      const cached = idempotency.get(key)!;
      result = cached.body;
      status = cached.status;
    } else if (request.method === "POST" && request.url === "/v1/customers") {
      const customer = {
        id: `cus_${randomUUID()}`,
        object: "customer",
        metadata: { business_id: params.get("metadata[business_id]") ?? "" },
      };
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
          usage: "off_session",
          customer,
          status: "requires_payment_method",
          payment_method: null,
          client_secret: `${id}_secret_test`,
        };
        setups.set(id, setup);
        result = setup;
      }
    } else if (request.method === "POST" && request.url === "/v1/payment_intents") {
      const customer = params.get("customer");
      const method = params.get("payment_method");
      if (
        customer &&
        method &&
        methods.get(method)?.customer === customer &&
        params.get("confirm") === "false"
      ) {
        const payment = {
          id: `pi_${randomUUID()}`,
          object: "payment_intent",
          client_secret: "pi_secret_test",
          metadata: {
            invoice_id: params.get("metadata[invoice_id]") ?? "",
            attempt_id: params.get("metadata[attempt_id]") ?? "",
          },
          customer,
          payment_method: method,
          // oxlint-disable-next-line no-restricted-globals -- Stripe sends amounts as integer cents.
          amount: Number(params.get("amount")),
          currency: "usd",
          amount_received: 0,
          status: "requires_confirmation",
        };
        payments.set(payment.id, payment);
        result = payment;
      }
    } else if (request.method === "POST" && request.url === "/v1/refunds") {
      const payment = payments.get(params.get("payment_intent") ?? "");
      // oxlint-disable-next-line no-restricted-globals -- Stripe sends amounts as integer cents.
      const amount = Number(params.get("amount"));
      const already = [...refunds.values()]
        .filter((refund) => refund.payment_intent === payment?.id)
        .reduce((sum, refund) => sum + refund.amount, 0);
      if (
        payment?.status === "succeeded" &&
        amount > 0 &&
        amount + already <= payment.amount_received
      ) {
        const refund = {
          id: `re_${randomUUID()}`,
          object: "refund",
          payment_intent: payment.id,
          amount,
          currency: "usd",
          status: "succeeded",
          metadata: { purchaseId: params.get("metadata[purchaseId]") ?? "" },
        };
        refunds.set(refund.id, refund);
        result = refund;
      }
    } else if (request.method === "POST" && request.url?.endsWith("/cancel")) {
      const payment = payments.get(request.url.split("/").at(-2) ?? "");
      if (
        payment &&
        ["requires_confirmation", "requires_action", "requires_payment_method"].includes(
          payment.status,
        )
      ) {
        payment.status = "canceled";
        result = payment;
      }
    } else if (request.method === "POST" && request.url?.endsWith("/confirm")) {
      const payment = payments.get(request.url.split("/").at(-2) ?? "");
      if (payment) {
        if (declinedMethods.has(payment.payment_method)) {
          payment.status = "requires_payment_method";
          result = {
            error: {
              type: "card_error",
              code: "card_declined",
              message: "Card declined",
              payment_intent: payment,
            },
          };
          status = 402;
        } else {
          payment.status = processingMethods.has(payment.payment_method)
            ? "processing"
            : actionMethods.has(payment.payment_method)
              ? "requires_action"
              : "succeeded";
          if (payment.status === "succeeded") {
            payment.amount_received = payment.amount;
            charged.add(payment.id);
          }
          result = payment;
        }
      }
    } else if (request.method === "GET") {
      const url = new URL(request.url ?? "/", "http://stripe.test");
      if (url.pathname === "/v1/customers")
        result = { data: [...customers.values()], has_more: false };
      if (url.pathname === "/v1/payment_intents")
        result = {
          data: [...payments.values()].filter(
            (p) => p.customer === url.searchParams.get("customer"),
          ),
          has_more: false,
        };
      if (url.pathname === "/v1/refunds")
        result = {
          object: "list",
          data: [...refunds.values()].filter(
            (refund) => refund.payment_intent === url.searchParams.get("payment_intent"),
          ),
          has_more: false,
        };
      const id = request.url?.split("/").at(-1) ?? "";
      if (request.url?.startsWith("/v1/setup_intents/")) result = setups.get(id);
      if (request.url?.startsWith("/v1/payment_methods/")) result = methods.get(id);
      if (request.url?.startsWith("/v1/payment_intents/")) result = payments.get(id);
    }
    if (!result) {
      response
        .writeHead(400)
        .end(JSON.stringify({ error: { message: "Invalid fixture request" } }));
      return;
    }
    if (request.method === "POST" && key)
      idempotency.set(key, { body: structuredClone(result), status });
    if (faults.dropConfirmationResponses && request.url?.endsWith("/confirm")) {
      response.destroy();
      return;
    }
    if (faults.dropRefundResponses && request.url === "/v1/refunds") {
      response.destroy();
      return;
    }
    response.writeHead(status).end(JSON.stringify(result));
  });
  return {
    server,
    customers,
    setups,
    methods,
    payments,
    declinedMethods,
    processingMethods,
    actionMethods,
    faults,
    charged,
    refunds,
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
