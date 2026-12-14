import { describe, expect, test } from "vitest";
import { buildHnAlgoliaSearchPayload } from "../src/services/jobs-wire.ts";

const payload = (search: string) =>
  buildHnAlgoliaSearchPayload([], new URL(`https://hn.example/api/v1/search?${search}`));

describe("buildHnAlgoliaSearchPayload paging values", () => {
  test("a hex, exponent or fractional page size falls back to the default", () => {
    expect(payload("hitsPerPage=0x10").hitsPerPage).toBe(10);
    expect(payload("hitsPerPage=1e2").hitsPerPage).toBe(10);
    expect(payload("hitsPerPage=2.5").hitsPerPage).toBe(10);
    expect(payload("limit=0x10").hitsPerPage).toBe(10);
    expect(payload("page=0x2").page).toBe(0);
    expect(payload("page=1e1").page).toBe(0);
    expect(payload("page=2.5").page).toBe(0);
  });

  test("whole decimal paging values still read and clamp", () => {
    expect(payload("hitsPerPage=25&page=2")).toMatchObject({ hitsPerPage: 25, page: 2 });
    expect(payload("hitsPerPage=100").hitsPerPage).toBe(50);
    expect(payload("limit=5").hitsPerPage).toBe(5);
    expect(payload("page=-1").page).toBe(0);
  });
});
