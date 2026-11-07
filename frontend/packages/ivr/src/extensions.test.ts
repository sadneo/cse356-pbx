import { describe, expect, it } from "vitest";
import { buildDemoFlow } from "./demo";
import { collectExtensionNumbers } from "./extensions";

describe("collectExtensionNumbers", () => {
  it("finds transfer targets and ring group members of the demo flow", () => {
    const flow = buildDemoFlow({
      kitchenExtension: "101",
      counterExtension: "102",
      timezone: "UTC",
    });
    expect(collectExtensionNumbers(flow).sort()).toEqual(["101", "102"]);
  });

  it("ignores external numbers", () => {
    expect(
      collectExtensionNumbers({
        nodes: {
          out: {
            type: "transfer",
            id: "out",
            target: { kind: "external", number: "+15551230000" },
          },
        },
      }),
    ).toEqual([]);
  });
});
