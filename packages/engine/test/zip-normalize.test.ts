import { describe, expect, test } from "vitest";
import { isKnownZip, normalizeZip, zipForArea } from "../src/packs/dating/zips.ts";

describe("normalizeZip ZIP+4 boundary", () => {
  test.each([
    ["10025", "10025"],
    ["zip 10025", "10025"],
    ["10025-1234", "10025"],
    ["zip 10025-1234 please", "10025"],
  ])("reads %j as %j", (text, expected) => {
    expect(normalizeZip(text)).toBe(expected);
  });

  test.each([
    "10025-12345",
    "10025-123",
    "10025-1234-5",
    "10025-10027",
  ])("does not truncate malformed ZIP+4 text %j", (text) => {
    expect(normalizeZip(text)).toBeUndefined();
    expect(isKnownZip(text)).toBe(false);
  });
});

describe("zipForArea area spellings", () => {
  test("an area named without its apostrophe finds the same zip", () => {
    expect(zipForArea("Hell's Kitchen", "nyc")?.zip).toBe("10019");
    expect(zipForArea("hells kitchen", "nyc")?.zip).toBe("10019");
  });

  test("Saint spelled out finds the St. area zip", () => {
    expect(zipForArea("St. George", "nyc")?.zip).toBe("10301");
    expect(zipForArea("saint george", "nyc")?.zip).toBe("10301");
    expect(zipForArea("saint albans", "nyc")?.zip).toBe("11412");
    expect(zipForArea("saint francis wood", "sf")?.zip).toBe("94127");
  });

  test("other areas are unchanged", () => {
    expect(zipForArea("Astoria", "nyc")?.zip).toBe("11102");
    expect(zipForArea("not a real neighborhood", "nyc")).toBeUndefined();
  });
});
