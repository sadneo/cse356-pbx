import { expect, test } from "vitest";
import { assetResponse } from "../src/assets.ts";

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
  const response = await assetResponse(store, { id: "test-id", objectKey: "key" }, signal);
  expect(response.headers.get("content-type")).toBe("audio/wav");
  expect(response.headers.get("content-length")).toBe("1000000");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array([1, 2]));
  await reader.cancel();
});
