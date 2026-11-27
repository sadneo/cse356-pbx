import { expect, test } from "vitest";
import { assetResponse, mediaCursor } from "../src/assets.ts";

test("media cursors preserve PostgreSQL submillisecond precision", () => {
  const id = "b9e1d498-f997-47b1-854f-257cecc9c56a";
  const cursor = Buffer.from(JSON.stringify(["2026-11-12 12:00:00.123456+00", id])).toString(
    "base64url",
  );
  expect(mediaCursor(cursor)).toEqual(["2026-11-12 12:00:00.123456+00", id]);
});
test("media cursors reject impossible calendar dates before SQL casts", () => {
  const cursor = Buffer.from(
    JSON.stringify(["2026-02-30T12:00:00Z", "b9e1d498-f997-47b1-854f-257cecc9c56a"]),
  ).toString("base64url");
  expect(() => mediaCursor(cursor)).toThrow(expect.objectContaining({ status: 400 }));
});

test("playback returns a stream without buffering the complete object", async () => {
  const signal = new AbortController().signal;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array([1, 2]));
    },
  });
  const store = {
    put: async () => {},
    remove: async () => {},
    get: async (_key: string, abort?: AbortSignal) => {
      expect(abort).toBe(signal);
      return { body, byteSize: 1000000 };
    },
  };
  const response = await assetResponse(
    { store },
    { id: "test-id", objectKey: "key", codec: "wav", byteSize: 0 },
    signal,
  );
  expect(response.headers.get("content-type")).toBe("audio/wav");
  expect(response.headers.get("content-length")).toBe("1000000");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array([1, 2]));
  await reader.cancel();
});
