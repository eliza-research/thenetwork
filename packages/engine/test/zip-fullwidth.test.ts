import { describe, expect, test } from "vitest";
import { isKnownZip, normalizeZip } from "../src/packs/dating/zips.ts";
describe("normalizeZip fullwidth digits", () => {
  test("reads a zip typed with fullwidth digits or a unicode dash", () => {
    expect(normalizeZip("１００２５")).toBe("10025");
    expect(normalizeZip("zip １００２５-１２３４ please")).toBe("10025");
    expect(normalizeZip("10025–1234")).toBe("10025");
    expect(isKnownZip("１００２５")).toBe(true);
  });
  test("plain and malformed zips are unchanged", () => {
    expect(normalizeZip("10025-1234")).toBe("10025");
    expect(normalizeZip("１００２５-１２３")).toBeUndefined();
    expect(normalizeZip("10025-123")).toBeUndefined();
  });
});
