import { afterEach, expect, test, vi } from "vitest";
import { objectStore } from "../src/storage.ts";

afterEach(() => vi.unstubAllEnvs());
test("missing storage settings are lazy and fail audio with a redacted 503", async () => {
  for (const key of [
    "S3_ENDPOINT",
    "S3_REGION",
    "S3_BUCKET",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
  ])
    vi.stubEnv(key, "");
  const store = objectStore();
  for (const operation of [
    () => store.get("test"),
    () => store.put("test", new Blob([]).stream()),
    () => store.remove("test"),
  ])
    await expect(operation()).rejects.toMatchObject({
      status: 503,
      message: "Audio storage unavailable",
    });
});
