import { describe, expect, it } from "vitest";
import { customerDestinationRates, parseRateDeckCsv } from "./rate-deck";

describe("parseRateDeckCsv", () => {
  it("reads the course header shape (prefix, destination, price per minute)", () => {
    const csv = [
      "prefix,destination,price per minute",
      "1,United States,0.008",
      "44,United Kingdom,0.01",
      ",International other,0.0125",
    ].join("\n");
    expect(parseRateDeckCsv(csv)).toEqual([
      { prefix: "1", ratePerMinute: "0.008000" },
      { prefix: "44", ratePerMinute: "0.010000" },
      { prefix: "", ratePerMinute: "0.012500" },
    ]);
  });

  it("strips a BOM, quoted destination names, and a leading plus on the prefix", () => {
    const csv = '\uFEFFprefix,destination,rate\n"+81","Japan, mobile",0.02\n1201,New Jersey,0.015';
    expect(parseRateDeckCsv(csv)).toEqual([
      { prefix: "81", ratePerMinute: "0.020000" },
      { prefix: "1201", ratePerMinute: "0.015000" },
    ]);
  });

  it("keeps the last row when a prefix repeats and skips empty or invalid rates", () => {
    const csv = ["prefix,rate", "44,0.01", "44,0.03", "99,", "abc,nope", "1,-1"].join("\n");
    expect(parseRateDeckCsv(csv)).toEqual([{ prefix: "44", ratePerMinute: "0.030000" }]);
  });
});

describe("customerDestinationRates", () => {
  it("maps US rows to the catalog overage and international rows to 6× vendor, min 6 cents", () => {
    expect(
      customerDestinationRates(
        [
          { vendor: "us", prefix: "1", ratePerMinute: 0.008 },
          { vendor: "intl", prefix: "", ratePerMinute: 0.01 },
          { vendor: "intl", prefix: "81", ratePerMinute: 0.02 },
        ],
        5,
      ),
    ).toEqual([
      { prefix: "1", kind: "us", centsPerMinute: 5 },
      { prefix: "81", kind: "intl", centsPerMinute: 12 },
      { prefix: "", kind: "intl", centsPerMinute: 6 },
    ]);
  });

  it("synthesizes a US +1 row when the deck has only international prefixes", () => {
    expect(
      customerDestinationRates([{ vendor: "intl", prefix: "44", ratePerMinute: 0.01 }], 5),
    ).toEqual([
      { prefix: "1", kind: "us", centsPerMinute: 5 },
      { prefix: "44", kind: "intl", centsPerMinute: 6 },
    ]);
  });
});
