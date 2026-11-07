import { buildBlankFlow, buildDemoFlow, parseFlow } from "@pbx/ivr";
import { describe, expect, it } from "vitest";
import { addNode, nextFreeDigit, newNodeId, removeNode } from "./flow-editor";

const context = { timezone: "America/New_York" };

describe("addNode", () => {
  it("creates ids that do not clash", () => {
    const flow = buildBlankFlow();
    const first = addNode(flow, "hangup", context);
    const second = addNode(first.flow, "hangup", context);
    expect(first.id).toBe("hangup-1");
    expect(second.id).toBe("hangup-2");
    expect(newNodeId(second.flow, "hangup")).toBe("hangup-3");
  });

  it("adds nodes that are valid right away", () => {
    let flow = buildBlankFlow();
    for (const type of ["menu", "hold", "hours", "hangup", "voicemail", "play"] as const) {
      flow = addNode(flow, type, context).flow;
    }
    // Unreachable nodes only produce warnings; the transfer and ring group nodes need input.
    expect(parseFlow(flow).ok).toBe(true);
  });

  it("makes the first node of an empty flow the entry node", () => {
    const empty = { schemaVersion: 1 as const, entryNodeId: "", nodes: {} };
    const { flow, id } = addNode(empty, "menu", context);
    expect(flow.entryNodeId).toBe(id);
  });
});

describe("removeNode", () => {
  const demo = () =>
    buildDemoFlow({ kitchenExtension: "101", counterExtension: "102", timezone: "UTC" });

  it("drops menu options and optional links that point at the removed node", () => {
    const flow = removeNode(demo(), "kitchen");
    const menu = flow.nodes["main-menu"];
    expect(menu?.type === "menu" && menu.options.map((option) => option.digit)).toEqual([
      "2",
      "3",
      "9",
    ]);
    expect("kitchen" in flow.nodes).toBe(false);
    expect(parseFlow(flow).ok).toBe(true);
  });

  it("leaves required links empty so validation reports them", () => {
    const flow = removeNode(demo(), "counter-group");
    const hold = flow.nodes["please-hold"];
    expect(hold?.type === "hold" && hold.next).toBe("");
    expect(parseFlow(flow).ok).toBe(false);
  });

  it("moves the entry point when the entry node is removed", () => {
    const flow = removeNode(demo(), "hours");
    expect(flow.entryNodeId).not.toBe("hours");
    expect(flow.entryNodeId in flow.nodes).toBe(true);
  });
});

describe("nextFreeDigit", () => {
  it("returns the lowest unused key", () => {
    expect(nextFreeDigit([])).toBe("1");
    expect(nextFreeDigit(["1", "2", "3"])).toBe("4");
    expect(
      nextFreeDigit(["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "*", "#"]),
    ).toBeUndefined();
  });
});
