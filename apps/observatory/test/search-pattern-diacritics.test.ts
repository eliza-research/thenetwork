import { describe, expect, test } from "vitest";
import { searchPattern } from "../src/sources/source.ts";

describe("searchPattern diacritics", () => {
  test("a plain query finds accented text and the reverse", () => {
    expect(searchPattern("cafe").test("meet at the café")).toBe(true);
    expect(searchPattern("café").test("meet at the cafe")).toBe(true);
    expect(searchPattern("resume").test("send your résumé")).toBe(true);
    expect(searchPattern("nino").test("el niño")).toBe(true);
  });
  test("regex syntax in the query stays literal", () => {
    expect(searchPattern("a.c").test("abc")).toBe(false);
    expect(searchPattern("a.c").test("a.c")).toBe(true);
    expect(searchPattern("CAFE").test("café")).toBe(true);
  });
});
