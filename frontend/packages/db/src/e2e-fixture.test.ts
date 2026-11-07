import { parseFlow } from "@pbx/ivr";
import { describe, expect, it } from "vitest";
import { E2E_FORWARD_EXTENSION, E2E_SIMRING_EXTENSION, buildE2eFlow } from "./e2e-fixture";

describe("buildE2eFlow", () => {
  it("parses and covers forwarding and simultaneous ring", () => {
    const definition = buildE2eFlow();
    const parsed = parseFlow(definition);
    expect(parsed.ok).toBe(true);
    const menu = definition.nodes.menu;
    expect(menu?.type).toBe("menu");
    if (menu?.type !== "menu") return;
    const digits = menu.options.map((option) => option.digit);
    expect(digits).toEqual(expect.arrayContaining(["1", "2", "3", "4", "5", "9"]));
    expect(definition.nodes.forward).toMatchObject({
      type: "transfer",
      target: { kind: "extension", extension: E2E_FORWARD_EXTENSION },
    });
    expect(definition.nodes.simring).toMatchObject({
      type: "transfer",
      target: { kind: "extension", extension: E2E_SIMRING_EXTENSION },
    });
  });
});
