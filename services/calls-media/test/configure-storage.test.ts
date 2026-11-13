import { afterEach, expect, test, vi } from "vitest";
import { configureStorage } from "../src/configure-storage.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
function fixture({
  existing = false,
  staged = false,
  mismatch = false,
  interrupted = false,
  extra = false,
  down = false,
  removed = false,
  owner = false,
} = {}) {
  for (const [key, value] of Object.entries({
    GARAGE_ADMIN_URL: "http://garage.test",
    GARAGE_ADMIN_TOKEN: "private-token",
    GARAGE_LAYOUT: JSON.stringify([
      { hostname: "garage-0", zone: "host-a", capacityBytes: 1000000000 },
    ]),
    S3_BUCKET: "pbx-audio",
    S3_ACCESS_KEY_ID: "GK" + "a".repeat(24),
    S3_SECRET_ACCESS_KEY: "b".repeat(64),
  }))
    vi.stubEnv(key, value);
  const role = {
    id: "node-1",
    zone: mismatch ? "wrong" : "host-a",
    capacity: 1000000000,
    tags: ["garage-0"],
  };
  let roles = existing ? [role] : [];
  let changes = staged ? [role] : [];
  let version = existing || removed ? 1 : 0;
  let key = existing,
    bucket = existing,
    permitted = false,
    failOnce = interrupted;
  vi.stubGlobal("fetch", async (url: string | URL, options?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = options?.body ? JSON.parse(String(options.body)) : undefined;
    if (path.endsWith("GetClusterStatus"))
      return Response.json({
        layoutVersion: version,
        nodes: [
          { id: "node-1", hostname: "garage-0", isUp: !down, draining: false },
          ...(extra ? [{ id: "other", hostname: "surprise", isUp: true, draining: false }] : []),
        ],
      });
    if (path.endsWith("GetClusterLayout"))
      return Response.json({
        version,
        roles,
        stagedRoleChanges: changes,
        stagedParameters: null,
        parameters: { zoneRedundancy: "maximum" },
        partitionSize: 0,
      });
    if (path.endsWith("UpdateClusterLayout")) {
      changes = body.roles;
      return Response.json({});
    }
    if (path.endsWith("ApplyClusterLayout")) {
      roles = changes;
      changes = [];
      version = body.version;
      return Response.json({});
    }
    if (path.endsWith("GetKeyInfo")) return Response.json({}, { status: key ? 200 : 404 });
    if (path.endsWith("ImportKey")) {
      key = true;
      return Response.json({});
    }
    if (path.endsWith("GetBucketInfo"))
      return Response.json(
        {
          id: "bucket-1",
          keys: [
            {
              accessKeyId: "GK" + "a".repeat(24),
              permissions: { read: permitted, write: permitted, owner },
            },
          ],
        },
        { status: bucket ? 200 : 404 },
      );
    if (path.endsWith("CreateBucket")) {
      bucket = true;
      if (failOnce) {
        failOnce = false;
        throw new Error("interrupted secret-response");
      }
      return Response.json({ id: "bucket-1", keys: [] });
    }
    if (path.endsWith("AllowBucketKey")) {
      permitted = body.permissions.read && body.permissions.write && !body.permissions.owner;
      return Response.json({});
    }
    throw new Error("Unexpected admin operation");
  });
  return () => ({ roles, changes, version, key, bucket, permitted });
}
test.each([{}, { existing: true }, { staged: true }, { interrupted: true }])(
  "bootstrap is repeatable after partial completion: %j",
  async (options) => {
    const state = fixture(options);
    await configureStorage();
    await configureStorage();
    expect(state()).toMatchObject({
      roles: [{ id: "node-1", zone: "host-a", capacity: 1000000000 }],
      changes: [],
      version: 1,
      key: true,
      bucket: true,
      permitted: true,
    });
  },
);
test.each([
  { existing: true, mismatch: true },
  { staged: true, mismatch: true },
  { extra: true },
  { removed: true },
  { existing: true, owner: true },
])("refuses unexpected identity or placement: %j", async (options) => {
  fixture(options);
  await expect(configureStorage()).rejects.toThrow();
});
test("bounds polling for absent nodes", async () => {
  vi.useFakeTimers();
  fixture({ down: true });
  const check = expect(configureStorage()).rejects.toThrow("Timed out");
  await vi.advanceTimersByTimeAsync(302000);
  await check;
});
test("authorization errors fail without retrying or disclosing credentials", async () => {
  fixture();
  vi.stubGlobal("fetch", async () => new Response("secret-response", { status: 403 }));
  await expect(configureStorage()).rejects.toThrow("Garage admin request failed (403)");
});
