import { describe, expect, it } from "vitest";
import { isSameOrigin } from "./api-auth";

describe("isSameOrigin", () => {
  it("accepts an Origin that matches the Host", () => {
    expect(isSameOrigin("http://localhost:3000", "localhost:3000")).toBe(true);
    expect(isSameOrigin("https://app.example.com", "app.example.com")).toBe(true);
  });

  it("rejects other sites, missing headers and garbage", () => {
    expect(isSameOrigin("https://evil.example", "app.example.com")).toBe(false);
    expect(isSameOrigin("http://localhost:3001", "localhost:3000")).toBe(false);
    expect(isSameOrigin(null, "localhost:3000")).toBe(false);
    expect(isSameOrigin("http://localhost:3000", null)).toBe(false);
    expect(isSameOrigin("not a url", "localhost:3000")).toBe(false);
  });
});
