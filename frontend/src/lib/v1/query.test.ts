import { describe, expect, it } from "vitest";
import { ServiceError } from "./errors";
import { optionalQueryDate, optionalQueryEnum } from "./query";

describe("optionalQueryEnum", () => {
  it("returns undefined when the parameter is missing", () => {
    expect(
      optionalQueryEnum(new URL("http://x/api"), "kind", ["local", "toll_free"]),
    ).toBeUndefined();
  });

  it("returns a listed value", () => {
    expect(
      optionalQueryEnum(new URL("http://x/api?kind=toll_free"), "kind", ["local", "toll_free"]),
    ).toBe("toll_free");
  });

  it("rejects an unknown value instead of ignoring it", () => {
    try {
      optionalQueryEnum(new URL("http://x/api?kind=nope"), "kind", ["local", "toll_free"]);
      throw new Error("expected ServiceError");
    } catch (error) {
      expect(error).toBeInstanceOf(ServiceError);
      expect((error as ServiceError).status).toBe(400);
      expect((error as ServiceError).fields?.kind).toMatch(/local/);
    }
  });
});

describe("optionalQueryDate", () => {
  it("parses an ISO-8601 timestamp", () => {
    const value = optionalQueryDate(new URL("http://x/api?from=2026-01-01T00:00:00.000Z"), "from");
    expect(value?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });

  it("rejects garbage instead of ignoring it", () => {
    try {
      optionalQueryDate(new URL("http://x/api?from=yesterday"), "from");
      throw new Error("expected ServiceError");
    } catch (error) {
      expect(error).toBeInstanceOf(ServiceError);
      expect((error as ServiceError).status).toBe(400);
    }
  });
});
