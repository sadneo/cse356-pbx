import { randomBytes } from "node:crypto";
import { stringify } from "yaml";

import catalog from "../services/catalog.json" with { type: "json" };

const secret = () => randomBytes(32).toString("hex");
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const didwwApiKey = process.env.DIDWW_API_KEY;
const args = process.argv.slice(2);
const mode = args[0];
if (
  args.length > 1 ||
  (mode !== undefined &&
    !["--kamailio", "--pstn", "--cinder", "--postgres-backup", "--discord"].includes(mode))
) {
  throw new Error(
    "Usage: secrets:generate [--kamailio | --pstn | --cinder | --postgres-backup | --discord]",
  );
}
const pstnKeys = [
  "PSTN_US_USERNAME",
  "PSTN_US_PASSWORD",
  "PSTN_INTL_USERNAME",
  "PSTN_INTL_PASSWORD",
] as const;
if (mode === "--pstn") {
  const missing = pstnKeys.filter((key) => !process.env[key]);
  if (missing.length)
    throw new Error(
      `Set ${missing.join(", ")} to the PSTN vendor credentials from Course Services`,
    );
}
// Standard OpenStack environment names, as exported by an application credential openrc.
const cinderKeys = [
  "OS_AUTH_URL",
  "OS_REGION_NAME",
  "OS_APPLICATION_CREDENTIAL_ID",
  "OS_APPLICATION_CREDENTIAL_SECRET",
] as const;
if (mode === "--cinder") {
  const missing = cinderKeys.filter((key) => !process.env[key]);
  if (missing.length)
    throw new Error(`Set ${missing.join(", ")} to an OpenStack application credential`);
}
const discordWebhookUrl = process.env.DISCORD_WEBHOOK_URL;
if (mode === "--discord" && !discordWebhookUrl?.startsWith("https://"))
  throw new Error("Set DISCORD_WEBHOOK_URL to the alert channel's Discord webhook URL");
// gcfg treats ; and # as comments in bare values, so quote every value.
const gcfgValue = (value: string | undefined) =>
  `"${(value ?? "").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
if (mode === undefined) {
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
      mode === "--discord"
        ? [
            {
              apiVersion: "v1",
              kind: "Secret",
              metadata: { name: "pbx-alertmanager-discord", namespace: "pbx" },
              stringData: { webhookUrl: discordWebhookUrl },
            },
          ]
        : mode === "--postgres-backup"
          ? [
              {
                apiVersion: "v1",
                kind: "Secret",
                metadata: { name: "pbx-postgres-backup", namespace: "pbx" },
                stringData: {
                  accessKeyId: `GK${randomBytes(12).toString("hex")}`,
                  secretAccessKey: secret(),
                  // Garage's s3_region (garage.nix); Barman Cloud reads the region from a Secret.
                  region: "garage",
                },
              },
            ]
          : mode === "--cinder"
            ? [
                {
                  apiVersion: "v1",
                  kind: "Secret",
                  metadata: { name: "cinder-csi-cloud-config", namespace: "kube-system" },
                  stringData: {
                    "cloud.conf": [
                      "[Global]",
                      `auth-url=${gcfgValue(process.env.OS_AUTH_URL)}`,
                      `region=${gcfgValue(process.env.OS_REGION_NAME)}`,
                      `application-credential-id=${gcfgValue(process.env.OS_APPLICATION_CREDENTIAL_ID)}`,
                      `application-credential-secret=${gcfgValue(process.env.OS_APPLICATION_CREDENTIAL_SECRET)}`,
                      "[BlockStorage]",
                      // The course cloud's Cinder only has the "nova" zone, unlike its compute zones.
                      "ignore-volume-az=true",
                      "",
                    ].join("\n"),
                  },
                },
              ]
            : mode === "--pstn"
              ? [
                  {
                    apiVersion: "v1",
                    kind: "Secret",
                    metadata: { name: "pbx-pstn", namespace: "pbx" },
                    stringData: Object.fromEntries(pstnKeys.map((key) => [key, process.env[key]])),
                  },
                ]
              : mode === "--kamailio"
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
