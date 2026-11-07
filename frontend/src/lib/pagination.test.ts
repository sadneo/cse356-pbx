import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_SIZE,
  hasCallSearchFilters,
  listPageHref,
  pageCount,
  pageOffset,
  parseListPage,
} from "./pagination";

describe("parseListPage", () => {
  it("defaults to page 1 and 25 rows", () => {
    expect(parseListPage({})).toEqual({ page: 1, pageSize: DEFAULT_PAGE_SIZE });
  });

  it("accepts 10, 25, or 50", () => {
    expect(parseListPage({ page: "2", size: "10" })).toEqual({ page: 2, pageSize: 10 });
    expect(parseListPage({ size: "50" })).toEqual({ page: 1, pageSize: 50 });
  });

  it("rejects a size that is not one of the allowed values", () => {
    expect(parseListPage({ size: "7" }).pageSize).toBe(DEFAULT_PAGE_SIZE);
    expect(parseListPage({ size: "100" }).pageSize).toBe(DEFAULT_PAGE_SIZE);
  });
});

describe("page math", () => {
  it("computes a zero-based offset", () => {
    expect(pageOffset(1, 25)).toBe(0);
    expect(pageOffset(3, 10)).toBe(20);
  });

  it("never reports zero pages", () => {
    expect(pageCount(0, 25)).toBe(1);
    expect(pageCount(26, 25)).toBe(2);
  });
});

describe("listPageHref", () => {
  it("omits the default size and page 1", () => {
    expect(listPageHref("/dashboard/calls", new URLSearchParams(), { page: 1, size: 25 })).toBe(
      "/dashboard/calls",
    );
  });

  it("keeps other filters", () => {
    const current = new URLSearchParams("number=555&direction=incoming");
    expect(listPageHref("/dashboard/calls", current, { page: 2, size: 10 })).toBe(
      "/dashboard/calls?number=555&direction=incoming&page=2&size=10",
    );
  });
});

describe("hasCallSearchFilters", () => {
  it("is false for a plain browse", () => {
    expect(hasCallSearchFilters({})).toBe(false);
  });

  it("is true when any search field is set", () => {
    expect(hasCallSearchFilters({ number: "555" })).toBe(true);
    expect(hasCallSearchFilters({ outcome: "answered" })).toBe(true);
  });
});
