import { mkdtemp, mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { drainSpool, runSpool, spoolUpload } from "../src/spool.ts";

// A RIFF header whose length FreeSWITCH has set (or, unfinished, left at 0), then the name.
const wav = (name: string, finished = true) => {
  const header = Buffer.from("RIFF\0\0\0\0");
  header.writeUInt32LE(finished ? name.length : 0, 4);
  return Buffer.concat([header, Buffer.from(name)]);
};
async function spool(files: Record<string, number>, unfinished: string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "spool-"));
  await mkdir(join(dir, "recordings"));
  for (const [name, ageMs] of Object.entries(files)) {
    const path = join(dir, "recordings", `${name}.wav`);
    await writeFile(path, wav(name, !unfinished.includes(name)));
    const at = new Date(Date.now() - ageMs);
    await utimes(path, at, at);
  }
  return dir;
}
const ls = async (dir: string, path: string) =>
  (await readdir(join(dir, path)).catch(() => [])).sort();

test("accepted uploads leave the spool, retryable ones stay, and rejected ones move aside", async () => {
  const minute = 60_000;
  const dir = await spool({
    ok: minute,
    again: minute,
    busy: minute,
    slow: minute,
    bad: minute,
    fresh: 1_000,
  });
  const statuses: Record<string, number> = { ok: 201, again: 200, busy: 503, slow: 408, bad: 409 };
  const sent: string[] = [];
  await drainSpool(dir, async (route, query, path) => {
    sent.push(`${route}?${query}`);
    expect((await readFile(path)).subarray(8).toString()).toBe(query);
    return statuses[query]!;
  });
  expect(sent).not.toContain("recordings?fresh");
  expect(await ls(dir, "recordings")).toEqual(["busy.wav", "fresh.wav", "slow.wav"]);
  expect(await ls(dir, "failed/recordings")).toEqual(["bad.wav"]);
});

test("recordings wait until FreeSWITCH finishes them, however long media pauses", async () => {
  const dir = await spool({ paused: 10 * 60_000, abandoned: 25 * 60 * 60_000 }, [
    "paused",
    "abandoned",
  ]);
  const sent: string[] = [];
  await drainSpool(dir, async (_route, query) => {
    sent.push(query);
    return 400;
  });
  expect(sent).toEqual(["abandoned"]);
  expect(await ls(dir, "recordings")).toEqual(["paused.wav"]);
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
  await drainSpool(dir, async (route, _query, path) => {
    sent.push(`${route}:${(await readFile(path, "utf8")).trim()}`);
    return 202;
  });
  expect(sent).toEqual(["kamailio-cdr:1700000000", "kamailio-cdr:1700000060"]);
  expect(await ls(dir, "kamailio-cdr")).toEqual(["cdr_1700000120.jsonl"]);
});

test("uploads stream the file with its length, and an early rejection still reports its status", async () => {
  const received: string[] = [];
  const server = createServer((req, res) => {
    if (req.url!.includes("big")) {
      // Node's server discards the unread body after an early response, as calls-media's does.
      res.writeHead(413).end();
      return;
    }
    let bytes = 0;
    req.on("data", (chunk: Buffer) => (bytes += chunk.length));
    req.on("end", () => {
      received.push(`${req.url} ${req.headers["content-length"]} ${bytes}`);
      res.writeHead(201).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const upload = spoolUpload(`http://127.0.0.1:${port}`, `http://127.0.0.1:${port}`, "token");
  const dir = await mkdtemp(join(tmpdir(), "upload-"));
  const ok = join(dir, "ok.wav"),
    big = join(dir, "big.wav");
  await writeFile(ok, Buffer.alloc(1_000_000));
  await writeFile(big, Buffer.alloc(8_000_000));
  try {
    expect(await upload("recordings", "id=ok", ok, 1_000_000)).toBe(201);
    expect(received).toEqual(["/internal/recordings?id=ok 1000000 1000000"]);
    expect(await upload("recordings", "id=big", big, 8_000_000)).toBe(413);
  } finally {
    server.close();
  }
});

test("recordings upload in parallel", async () => {
  const dir = await spool(Object.fromEntries(["a", "b", "c", "d"].map((n) => [n, 60_000])));
  let inFlight = 0,
    peak = 0;
  await drainSpool(dir, async () => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight--;
    return 201;
  });
  expect(peak).toBe(4);
  expect(await ls(dir, "recordings")).toEqual([]);
});

test("a recordings backlog does not hold up voicemail", async () => {
  const dir = await spool(
    Object.fromEntries(["a", "b", "c", "d", "e", "f", "g"].map((n) => [n, 60_000])),
  );
  await mkdir(join(dir, "voicemail-messages"));
  const message = join(dir, "voicemail-messages", "message.wav");
  await writeFile(message, wav("message"));
  const at = new Date(Date.now() - 60_000);
  await utimes(message, at, at);
  let recordingsDone = 0,
    recordingsDoneAtVoicemail = -1;
  let release = () => {};
  const recordingsHeld = new Promise<void>((resolve) => (release = resolve));
  await drainSpool(dir, async (route) => {
    if (route === "voicemail-messages") {
      recordingsDoneAtVoicemail = recordingsDone;
      release();
    } else {
      await recordingsHeld;
      recordingsDone++;
    }
    return 201;
  });
  expect(recordingsDoneAtVoicemail).toBe(0);
  expect(await ls(dir, "voicemail-messages")).toEqual([]);
});

test("voicemail spooled during a long recordings pass goes out before that pass ends", async () => {
  const dir = await spool({ held: 60_000 });
  await mkdir(join(dir, "voicemail-messages"));
  const stop = new AbortController();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let delivered = () => {};
  const voicemailDelivered = new Promise<void>((resolve) => (delivered = resolve));
  const running = runSpool(
    dir,
    async (route) => {
      if (route === "recordings") await held;
      else delivered();
      return 201;
    },
    { intervalMs: 5, signal: stop.signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const message = join(dir, "voicemail-messages", "message.wav");
  await writeFile(message, wav("message"));
  const at = new Date(Date.now() - 60_000);
  await utimes(message, at, at);
  await voicemailDelivered;
  release();
  stop.abort();
  await running;
  expect(await ls(dir, "voicemail-messages")).toEqual([]);
  expect(await ls(dir, "recordings")).toEqual([]);
});
