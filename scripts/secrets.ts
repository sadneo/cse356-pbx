import { randomBytes } from "node:crypto";
import { stringify } from "yaml";

import catalog from "../services/catalog.json" with { type: "json" };

const secret = () => randomBytes(32).toString("hex");
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const didwwApiKey = process.env.DIDWW_API_KEY;
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--kamailio")) {
  throw new Error("Usage: secrets:generate [--kamailio]");
}
if (args[0] !== "--kamailio") {
  if (!stripeSecretKey)
    throw new Error("Set STRIPE_SECRET_KEY before generating deployment secrets");
  if (!didwwApiKey)
    throw new Error("Set DIDWW_API_KEY to the DID provider api-key from the Course Services tab");
}
const databaseSecret = (service: string, username: string) => {
  const password = secret();
  return {
    apiVersion: "v1",
    kind: "Secret",
    type: "kubernetes.io/basic-auth",
    metadata: {
      name: `pbx-${service}-database`,
      namespace: "pbx",
      labels: { "cnpg.io/reload": "true" },
    },
    stringData: {
      username,
      password,
      DATABASE_URL: `postgres://${username}${service === "kamailio" ? "" : `:${password}`}@postgres-rw.pbx.svc.cluster.local:5432/pbx`,
    },
  };
};
const items = [
  ...(process.env.OPERATOR_PASSWORD_HASH
    ? [
        {
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: "pbx-operator", namespace: "pbx" },
          stringData: { passwordHash: process.env.OPERATOR_PASSWORD_HASH },
        },
      ]
    : []),
  {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-billing-gateway", namespace: "pbx" },
    stringData: { STRIPE_SECRET_KEY: stripeSecretKey },
  },
  {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-internal", namespace: "pbx" },
    stringData: { token: secret() },
  },
  {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-garage", namespace: "pbx" },
    stringData: {
      rpcSecret: secret(),
      adminToken: secret(),
      // Garage requires access key IDs of the form GK followed by 24 hex digits.
      accessKeyId: `GK${randomBytes(12).toString("hex")}`,
      secretAccessKey: secret(),
    },
  },
  {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-didww", namespace: "pbx" },
    stringData: { apiKey: didwwApiKey },
  },
  ...Object.entries(catalog).flatMap(([service, { databaseRole: username }]) =>
    username === null ? [] : [databaseSecret(service, username)],
  ),
];

// Explicit operator command: pipe to a protected runtime file or encrypt with SOPS.
// Never run automatically on deployment, which would rotate existing credentials.
process.stdout.write(
  stringify({
    apiVersion: "v1",
    kind: "List",
    items:
      args[0] === "--kamailio"
        ? [
            databaseSecret("kamailio", "pbx_kamailio"),
            {
              apiVersion: "v1",
              kind: "Secret",
              metadata: { name: "pbx-freeswitch", namespace: "pbx" },
              stringData: { eventSocketPassword: secret() },
            },
          ]
        : items,
  }),
);
