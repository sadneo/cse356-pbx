import { describe, expect, it } from "vitest";
import { presentFlow } from "./flows";

const flow = {
  id: "11111111-1111-4111-8111-111111111111",
  tenantId: "22222222-2222-4222-8222-222222222222",
  name: "Main",
  description: null,
  publishedVersion: 1,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-02T00:00:00.000Z"),
};

describe("presentFlow", () => {
  it("omits definition from list payloads", () => {
    const listed = presentFlow(flow, { includeDefinition: false });
    expect(listed).not.toHaveProperty("definition");
    expect(listed.latestVersion).toBeNull();
  });

  it("includes definition on get and save", () => {
    const got = presentFlow(flow, {
      definition: { schemaVersion: 1, entryNodeId: "hang", nodes: {} },
      version: 1,
    });
    expect("definition" in got).toBe(true);
    if (!("definition" in got)) return;
    expect(got.definition).toEqual({ schemaVersion: 1, entryNodeId: "hang", nodes: {} });
    expect(got.latestVersion).toBe(1);
  });
});
