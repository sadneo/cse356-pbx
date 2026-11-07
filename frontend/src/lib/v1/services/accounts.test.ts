import { describe, expect, it } from "vitest";
import { updateAccountSchema } from "./accounts";

describe("updateAccountSchema", () => {
  it("accepts name and add-on flags", () => {
    expect(
      updateAccountSchema.parse({
        name: "Demo Pizza",
        internationalCalling: true,
        callRecording: false,
      }),
    ).toEqual({
      name: "Demo Pizza",
      internationalCalling: true,
      callRecording: false,
    });
  });

  it("rejects timezone because it is fixed at signup", () => {
    const result = updateAccountSchema.safeParse({ timezone: "Europe/Paris" });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.path).toEqual(["timezone"]);
  });

  it("rejects extraExtensionSlots; those are bought by creating an extension", () => {
    const result = updateAccountSchema.safeParse({ extraExtensionSlots: 9 });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.path).toEqual(["extraExtensionSlots"]);
  });

  it("rejects unknown fields", () => {
    expect(updateAccountSchema.safeParse({ sipDomain: "nope.example" }).success).toBe(false);
  });
});
