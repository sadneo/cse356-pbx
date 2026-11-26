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
  backup = false,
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
    ...(backup
      ? {
          BACKUP_S3_BUCKET: "pbx-pg-backups",
          BACKUP_S3_ACCESS_KEY_ID: "GK" + "c".repeat(24),
          BACKUP_S3_SECRET_ACCESS_KEY: "d".repeat(64),
        }
      : {}),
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
  const primary = "pbx-audio";
  const keys = new Set<string>(existing ? ["GK" + "a".repeat(24)] : []);
  const buckets = new Set<string>(existing ? [primary] : []);
  // Access key IDs granted read and write, by bucket alias; bucket IDs are their aliases.
  const grants = new Map<string, string[]>();
  let failOnce = interrupted;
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
    const query = new URL(url).searchParams;
    if (path.endsWith("GetKeyInfo"))
      return Response.json({}, { status: keys.has(query.get("id")!) ? 200 : 404 });
    if (path.endsWith("ImportKey")) {
      keys.add(body.accessKeyId);
      return Response.json({});
    }
    if (path.endsWith("GetBucketInfo")) {
      const alias = query.get("globalAlias")!;
      return Response.json(
        {
          id: alias,
          keys: [
            {
              accessKeyId: "GK" + "a".repeat(24),
              permissions: {
                read: !!grants.get(alias)?.length,
                write: !!grants.get(alias)?.length,
                owner: owner && alias === primary,
              },
            },
          ],
        },
        { status: buckets.has(alias) ? 200 : 404 },
      );
    }
    if (path.endsWith("CreateBucket")) {
      buckets.add(body.globalAlias);
      if (failOnce) {
        failOnce = false;
        throw new Error("interrupted secret-response");
      }
      return Response.json({ id: body.globalAlias, keys: [] });
    }
    if (path.endsWith("AllowBucketKey")) {
      if (body.permissions.read && body.permissions.write && !body.permissions.owner)
        grants.set(body.bucketId, [...(grants.get(body.bucketId) ?? []), body.accessKeyId]);
      return Response.json({});
    }
    throw new Error("Unexpected admin operation");
  });
  return () => ({
    roles,
    changes,
    version,
    key: keys.has("GK" + "a".repeat(24)),
    bucket: buckets.has(primary),
    permitted: !!grants.get(primary)?.includes("GK" + "a".repeat(24)),
    grants: Object.fromEntries([...grants].map(([alias, ids]) => [alias, [...new Set(ids)]])),
  });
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
test("grants the backup bucket only to its own key", async () => {
  const state = fixture({ backup: true });
  await configureStorage();
  await configureStorage();
  expect(state().grants).toEqual({
    "pbx-audio": ["GK" + "a".repeat(24)],
    "pbx-pg-backups": ["GK" + "c".repeat(24)],
  });
});
test("refuses a backup key equal to the application key", async () => {
  fixture({ backup: true });
  vi.stubEnv("BACKUP_S3_ACCESS_KEY_ID", "GK" + "a".repeat(24));
  await expect(configureStorage()).rejects.toThrow("Invalid Garage key configuration");
});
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
