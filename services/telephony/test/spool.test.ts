import { mkdtemp, mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { drainSpool } from "../src/spool.ts";

async function spool(files: Record<string, number>) {
  const dir = await mkdtemp(join(tmpdir(), "spool-"));
  await mkdir(join(dir, "recordings"));
  for (const [name, ageMs] of Object.entries(files)) {
    const path = join(dir, "recordings", `${name}.wav`);
    await writeFile(path, name);
    const at = new Date(Date.now() - ageMs);
    await utimes(path, at, at);
  }
  return dir;
}
const ls = async (dir: string, path: string) =>
  (await readdir(join(dir, path)).catch(() => [])).sort();

test("accepted uploads leave the spool, retryable ones stay, and rejected ones move aside", async () => {
  const minute = 60_000;
  const dir = await spool({ ok: minute, again: minute, busy: minute, bad: minute, fresh: 1_000 });
  const statuses: Record<string, number> = { ok: 201, again: 200, busy: 503, bad: 409 };
  const sent: string[] = [];
  await drainSpool(dir, async (route, query, body) => {
    sent.push(`${route}?${query}`);
    expect(body.toString()).toBe(query);
    return statuses[query]!;
  });
  expect(sent).not.toContain("recordings?fresh");
  expect(await ls(dir, "recordings")).toEqual(["busy.wav", "fresh.wav"]);
  expect(await ls(dir, "failed/recordings")).toEqual(["bad.wav"]);
});

test("undelivered CDRs are replayed and leave the spool once Telephony accepts them", async () => {
  const dir = await spool({});
  await mkdir(join(dir, "cdr"));
  const path = join(dir, "cdr", "a_leg.cdr.json");
  await writeFile(path, "{}");
  const old = new Date(Date.now() - 60_000);
  await utimes(path, old, old);
  const routes: string[] = [];
  await drainSpool(dir, async (route) => {
    routes.push(route);
    return 202;
  });
  expect(routes).toEqual(["cdr"]);
  expect(await ls(dir, "cdr")).toEqual([]);
});

test("missing mailboxes and outages are retried for a day, then set aside", async () => {
  const dir = await spool({ recent: 60 * 60_000, stale: 25 * 60 * 60_000 });
  await drainSpool(dir, async () => 404);
  expect(await ls(dir, "recordings")).toEqual(["recent.wav"]);
  await drainSpool(dir, async () => {
    throw new Error("connection refused");
  });
  expect(await ls(dir, "failed/recordings")).toEqual(["stale.wav"]);
});

test("Kamailio's newest call record file stays until Kamailio rotates past it", async () => {
  const dir = await spool({});
  await mkdir(join(dir, "kamailio-cdr"));
  const old = new Date(Date.now() - 5 * 60_000);
  for (const epoch of [1700000000, 1700000060, 1700000120]) {
    const path = join(dir, "kamailio-cdr", `cdr_${epoch}.jsonl`);
    await writeFile(path, `${epoch}\n`);
    await utimes(path, old, old);
  }
  const sent: string[] = [];
  await drainSpool(dir, async (route, _query, body) => {
    sent.push(`${route}:${body.toString().trim()}`);
    return 202;
  });
  expect(sent).toEqual(["kamailio-cdr:1700000000", "kamailio-cdr:1700000060"]);
  expect(await ls(dir, "kamailio-cdr")).toEqual(["cdr_1700000120.jsonl"]);
});
