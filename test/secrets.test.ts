import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { parse } from "yaml";

const generate = (args: string[], keys: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["--import", "tsx", "scripts/secrets.ts", ...args], {
    encoding: "utf8",
    env: { ...process.env, STRIPE_SECRET_KEY: "", DIDWW_API_KEY: "", ...keys },
  });

test("SIP edge secrets preserve existing gateway and provider credentials", () => {
  const result = generate(["--kamailio"]);
  expect(result.status).toBe(0);
  const manifest = parse(result.stdout);
  expect(manifest.items).toHaveLength(2);
  expect(manifest.items[1].metadata.name).toBe("pbx-freeswitch");
  expect(manifest.items[1].stringData.eventSocketPassword).toMatch(/^[0-9a-f]{64}$/);
  expect(manifest.items[0].metadata.name).toBe("pbx-kamailio-database");
  expect(manifest.items[0].stringData.DATABASE_URL).toBe(
    "postgres://pbx_kamailio@postgres-rw.pbx.svc.cluster.local:5432/pbx",
  );
  expect(manifest.items[0].stringData.password).toMatch(/^[0-9a-f]{64}$/);
});

test("RTPEngine's session store gets its own password", () => {
  const result = generate(["--valkey"]);
  expect(result.status).toBe(0);
  const [item, ...rest] = parse(result.stdout).items;
  expect(rest).toEqual([]);
  expect(item.metadata).toEqual({ name: "pbx-rtpengine-valkey", namespace: "pbx" });
  expect(item.stringData.password).toMatch(/^[0-9a-f]{64}$/);
});

test("full secret generation requires and retains both provider keys", () => {
  expect(generate([]).status).not.toBe(0);
  expect(generate([], { STRIPE_SECRET_KEY: "sk_test_fixture" }).status).not.toBe(0);
  const result = generate([], {
    STRIPE_SECRET_KEY: "sk_test_fixture",
    DIDWW_API_KEY: "didww-test-fixture",
  });
  expect(result.status).toBe(0);
  const manifest = parse(result.stdout);
  expect(manifest.items).toContainEqual({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-billing-gateway", namespace: "pbx" },
    stringData: { STRIPE_SECRET_KEY: "sk_test_fixture" },
  });
  expect(manifest.items).toContainEqual({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-didww", namespace: "pbx" },
    stringData: { apiKey: "didww-test-fixture" },
  });
});

test("PSTN vendor secrets require all four vendor credentials", () => {
  const keys = {
    PSTN_US_USERNAME: "us-user",
    PSTN_US_PASSWORD: "us-pass",
    PSTN_INTL_USERNAME: "intl-user",
    PSTN_INTL_PASSWORD: "intl-pass",
  };
  expect(generate(["--pstn"], { ...keys, PSTN_INTL_PASSWORD: "" }).status).not.toBe(0);
  const result = generate(["--pstn"], keys);
  expect(result.status).toBe(0);
  expect(parse(result.stdout).items).toEqual([
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "pbx-pstn", namespace: "pbx" },
      stringData: keys,
    },
  ]);
});
