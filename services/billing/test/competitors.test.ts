import { expect, test } from "vitest";
import { competitors, fetchCompetitors } from "../src/competitors.ts";

// Trimmed from each group's live response.
const samples: Record<string, unknown> = {
  "group-3": {
    products: [
      { code: "number_local", amount: "2.250000", product_details: {}, price_details: {} },
      { code: "extension", amount: "1.750000", product_details: {}, price_details: {} },
      {
        code: "plan_standard",
        amount: "9.500000",
        product_details: { name: "Standard", included_quantity: 3 },
        price_details: { included_us_seconds: 27000 },
      },
      { code: "call_recording", amount: "3.500000", product_details: {}, price_details: {} },
      { code: "international_calling", amount: "3.5", product_details: {}, price_details: {} },
      { code: "number_toll_free", amount: "3.000000", product_details: {}, price_details: {} },
    ],
  },
  "group-4": {
    plan: { name: "Business", priceCents: 850, includedExtensions: 5, includedUsMinutes: 500 },
    extensionCents: 175,
    localNumberCents: 220,
    tollFreeNumberCents: 350,
    intlCallingCents: 325,
    recordingCents: 350,
    perMinute: { usPerMin: 0.025, tollFreeInPerMin: 0.04, intlMultiplier: 2.5 },
  },
  "claudey-meatballs": {
    plan: { price: "9.0000", included_extensions: 1, included_us_minutes: 500 },
    extension: "9.0000",
    local_number: "2.7500",
    toll_free_number: "3.5000",
    international_addon: "3.5000",
    recording_addon: "3.9000",
    us_per_minute: "0.0300",
    incoming_toll_free: { US: "0.0450", GB: "0.0600" },
  },
  bat: {
    data: {
      plan: { included_extensions: 3, included_us_minutes: 100, price: "9.00" },
      extension: { price: "2.00", price_cents: 200 },
      local_number: { price: "2.75" },
      tollfree_number: { price: "3.25" },
      international_addon: { price: "3.00" },
      recording_addon: { price: "3.00" },
      us_overage_per_minute: "0.030000",
      incoming_tollfree_per_minute: "0.060000",
    },
  },
};

test("each group's response becomes our fields", () => {
  const normalized = Object.fromEntries(
    competitors.map(({ group, normalize }) => [group, normalize(samples[group])]),
  );
  expect(normalized["group-3"]).toEqual({
    plan: { price: "9.5", includedExtensions: 3, includedUsMinutes: 450 },
    extension: "1.75",
    localNumber: "2.25",
    tollFreeNumber: "3",
    internationalCalling: "3.5",
    callRecording: "3.5",
    usPerMinute: null,
    tollFreeInPerMinute: null,
  });
  expect(normalized["group-4"]).toMatchObject({
    plan: { price: "8.5", includedExtensions: 5, includedUsMinutes: 500 },
    localNumber: "2.2",
    usPerMinute: "0.025",
    tollFreeInPerMinute: "0.04",
  });
  expect(normalized["claudey-meatballs"]).toMatchObject({
    extension: "9",
    tollFreeInPerMinute: "0.045",
  });
  expect(normalized.bat).toMatchObject({ tollFreeNumber: "3.25", usPerMinute: "0.03" });
});

test("fetches only the hard-coded URLs, refuses redirects, and isolates failures", async () => {
  const calls: { url: string; redirect: RequestInit["redirect"] }[] = [];
  const result = await fetchCompetitors(async (input, init) => {
    const url = String(input);
    calls.push({ url, redirect: init?.redirect });
    if (url.includes("group-3")) return Response.json(samples["group-3"]);
    if (url.includes("group-4")) return new Response("down", { status: 502 });
    if (url.includes("claudey")) return new Response("x".repeat(1024 * 1024 + 1));
    return Response.json({ data: { plan: "free" } });
  });
  expect(calls.map((call) => call.url).toSorted()).toEqual([
    "https://bat.cse356.compas.cs.stonybrook.edu/api/pricing",
    "https://claudey-meatballs.cse356.compas.cs.stonybrook.edu/prices",
    "https://group-3.cse356.compas.cs.stonybrook.edu/v1/catalog",
    "https://group-4.cse356.compas.cs.stonybrook.edu/billing/prices",
  ]);
  expect(calls.every((call) => call.redirect === "error")).toBe(true);
  const byGroup = Object.fromEntries(result.groups.map((row) => [row.group, row]));
  expect(byGroup["group-3"]).toMatchObject({ error: null, prices: { extension: "1.75" } });
  expect(byGroup["group-4"]).toMatchObject({ prices: null, error: "HTTP 502" });
  expect(byGroup["claudey-meatballs"]).toMatchObject({
    prices: null,
    error: "Response is larger than 1 MB",
  });
  expect(byGroup.bat).toMatchObject({ prices: null, error: "Unexpected response format" });
});
