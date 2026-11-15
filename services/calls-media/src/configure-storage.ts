import { setTimeout as sleep } from "node:timers/promises";
import { requiredEnv } from "@pbx/runtime/http";

type Role = { id: string; zone: string; capacity: number; tags: string[]; remove?: boolean };
type Layout = {
  version: number;
  roles: Role[];
  stagedRoleChanges: Role[];
  stagedParameters?: unknown;
};
type Node = { id: string; hostname: string | null; isUp: boolean };

export async function configureStorage(): Promise<void> {
  const endpoint = requiredEnv("GARAGE_ADMIN_URL"),
    token = requiredEnv("GARAGE_ADMIN_TOKEN");
  const key = requiredEnv("S3_ACCESS_KEY_ID"),
    secret = requiredEnv("S3_SECRET_ACCESS_KEY"),
    bucket = requiredEnv("S3_BUCKET");
  if (!/^[A-Za-z0-9_.-]{8,}$/.test(key) || !/^[\x21-\x7e]{16,}$/.test(secret))
    throw new Error("Invalid Garage key configuration");
  let expected: { hostname: string; zone: string; capacityBytes: number }[];
  try {
    expected = JSON.parse(requiredEnv("GARAGE_LAYOUT"));
    if (
      !Array.isArray(expected) ||
      !expected.length ||
      expected.some(
        (n) =>
          !n ||
          typeof n.hostname !== "string" ||
          !n.hostname ||
          typeof n.zone !== "string" ||
          !n.zone ||
          !Number.isSafeInteger(n.capacityBytes) ||
          n.capacityBytes <= 0,
      ) ||
      new Set(expected.map((n) => n.hostname)).size !== expected.length
    )
      throw new Error();
  } catch {
    throw new Error("Invalid GARAGE_LAYOUT");
  }
  async function request<T>(operation: string, body?: unknown, missing = false): Promise<T | null> {
    for (let attempt = 0; attempt < 4; attempt++) {
      let response: Response;
      try {
        response = await fetch(new URL(`/v2/${operation}`, endpoint), {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(5000),
        });
      } catch (cause) {
        if (attempt === 3) throw new Error("Garage admin unavailable", { cause });
        await sleep(2000);
        continue;
      }
      if (missing && response.status === 404) return null;
      if (response.ok) {
        try {
          return (await response.json()) as T;
        } catch (cause) {
          throw new Error("Invalid Garage admin response", { cause });
        }
      }
      if (response.status < 500 || attempt === 3)
        throw new Error(`Garage admin request failed (${response.status})`);
      await response.body?.cancel();
      await sleep(2000);
    }
    throw new Error("Garage admin unavailable");
  }
  let nodes: Node[] = [];
  const deadline = Date.now() + 300000;
  for (;;) {
    const status = await request<{ nodes: Node[] }>("GetClusterStatus");
    nodes = status!.nodes;
    const seen = new Set<string>();
    for (const n of nodes) {
      if (!n.hostname || !expected.some((e) => e.hostname === n.hostname) || seen.has(n.hostname))
        throw new Error("Unexpected Garage node identity");
      seen.add(n.hostname);
    }
    if (nodes.length === expected.length && nodes.every((n) => n.isUp)) break;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for Garage nodes");
    await sleep(2000);
  }
  const roles = expected.map((e) => ({
    id: nodes.find((n) => n.hostname === e.hostname)!.id,
    zone: e.zone,
    capacity: e.capacityBytes,
    tags: [e.hostname],
  }));
  const matches = (actual: Role[], complete: boolean) =>
    (!complete || actual.length === roles.length) &&
    new Set(actual.map((r) => r.id)).size === actual.length &&
    actual.every((r) =>
      roles.some(
        (e) =>
          e.id === r.id &&
          !r.remove &&
          e.zone === r.zone &&
          e.capacity === r.capacity &&
          r.tags.length === 1 &&
          e.tags[0] === r.tags[0],
      ),
    );
  const layout = (await request<Layout>("GetClusterLayout"))!;
  if (layout.stagedParameters || !matches(layout.stagedRoleChanges, false))
    throw new Error("Unexpected staged Garage layout");
  if (layout.roles.length || layout.version !== 0) {
    if (!matches(layout.roles, true) || layout.stagedRoleChanges.length)
      throw new Error("Garage layout requires operator review");
  } else {
    await request("UpdateClusterLayout", { roles });
    await request("ApplyClusterLayout", { version: layout.version + 1 });
  }
  if (!(await request(`GetKeyInfo?id=${encodeURIComponent(key)}`, undefined, true)))
    await request("ImportKey", { accessKeyId: key, secretAccessKey: secret, name: "calls-media" });
  type Bucket = { id: string; keys: { accessKeyId: string; permissions: { owner: boolean } }[] };
  const info =
    (await request<Bucket>(
      `GetBucketInfo?globalAlias=${encodeURIComponent(bucket)}`,
      undefined,
      true,
    )) ?? (await request<Bucket>("CreateBucket", { globalAlias: bucket }));
  if (info!.keys.some((entry) => entry.accessKeyId === key && entry.permissions.owner))
    throw new Error("Garage key owner permissions require operator review");
  await request("AllowBucketKey", {
    bucketId: info!.id,
    accessKeyId: key,
    permissions: { read: true, write: true, owner: false },
  });
}
