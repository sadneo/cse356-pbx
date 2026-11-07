import { describe, expect, it } from "vitest";
import { parseFeatureDestination, unityMenuTarget } from "./features";

describe("parseFeatureDestination", () => {
  it("recognizes *98 and Unity hops", () => {
    expect(parseFeatureDestination("*98")).toEqual({ kind: "star98" });
    expect(parseFeatureDestination("unity")).toEqual({ kind: "unity-main" });
    expect(parseFeatureDestination("unity~m~1")).toEqual({ kind: "unity-menu", digit: "1" });
    expect(parseFeatureDestination("unity~m~")).toEqual({ kind: "unity-menu", digit: "" });
    expect(parseFeatureDestination("unity~saved")).toEqual({ kind: "unity-saved-prompt" });
    expect(parseFeatureDestination("unity~s~1")).toEqual({ kind: "unity-saved-digit", digit: "1" });
    expect(parseFeatureDestination("unity~new")).toEqual({ kind: "unity-new" });
    expect(parseFeatureDestination("fail~101")).toEqual({ kind: "fail", number: "101" });
    expect(parseFeatureDestination("vm~101")).toEqual({ kind: "vm", number: "101" });
  });

  it("parses playback hops including an empty digit and ##", () => {
    const id = "55555555-5555-4555-8555-555555555555";
    expect(parseFeatureDestination(`unity~play~${id}~during`)).toEqual({
      kind: "unity-play",
      messageId: id,
      phase: "during",
    });
    expect(parseFeatureDestination(`unity~d~${id}~new~~during`)).toEqual({
      kind: "unity-digit",
      messageId: id,
      folder: "new",
      digit: "",
      phase: "during",
    });
    expect(parseFeatureDestination(`unity~d~${id}~saved~##~during`)).toEqual({
      kind: "unity-digit",
      messageId: id,
      folder: "saved",
      digit: "##",
      phase: "during",
    });
  });

  it("ignores ordinary destinations", () => {
    expect(parseFeatureDestination("101")).toBeNull();
    expect(parseFeatureDestination("+15551230001")).toBeNull();
  });
});

describe("unityMenuTarget", () => {
  it("maps 1 to new messages and 3 to the saved-message prompt", () => {
    expect(unityMenuTarget("1")).toBe("unity~new XML public");
    expect(unityMenuTarget("3")).toBe("unity~saved XML public");
    expect(unityMenuTarget("9")).toBe("unity XML public");
  });
});
