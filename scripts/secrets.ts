import { randomBytes } from "node:crypto";
import { stringify } from "yaml";

const roles = {
  identity: "pbx_identity",
  pbx: "pbx_configuration",
  telephony: "pbx_telephony",
  "calls-media": "pbx_calls_media",
  billing: "pbx_billing",
  provisioning: "pbx_provisioning",
};
const secret = () => randomBytes(32).toString("hex");
const didwwApiKey = process.env.DIDWW_API_KEY;
if (!didwwApiKey)
  throw new Error("Set DIDWW_API_KEY to the DID provider api-key from the Course Services tab");
const items = [
  {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-internal", namespace: "pbx" },
    stringData: { token: secret() },
  },
  {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-didww", namespace: "pbx" },
    stringData: { apiKey: didwwApiKey },
  },
  ...Object.entries(roles).map(([service, username]) => {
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
        DATABASE_URL: `postgres://${username}:${password}@postgres-rw.pbx.svc.cluster.local:5432/pbx`,
      },
    };
  }),
];

// Explicit operator command: pipe to a protected runtime file or encrypt with SOPS.
// Never run automatically on deployment, which would rotate existing credentials.
process.stdout.write(stringify({ apiVersion: "v1", kind: "List", items }));
