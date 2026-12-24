import { describe, expect, test } from "vitest";
import { extractLoveProfile, loveOnboardTags, validateLoveReading } from "../src/packs/love/extract.ts";
import { cellMiles, isKnownZip, normalizeZip, zipCentroid, zipForArea } from "../src/packs/love/zips.ts";

describe("normalizeZip ZIP+4 boundary", () => {
  test.each([
    ["10025", "10025"],
    ["zip 10025", "10025"],
    ["10025-1234", "10025"],
    ["zip 10025-1234 please", "10025"],
    ["12345 Main St, New York, NY 10001", "10001"],
    ["Apt 54321, zip 10025-1234", "10025"],
    ["99999", "99999"],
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

  test("resolves known zipCentroid even when an earlier 5-digit number appears in the text", () => {
    expect(zipCentroid("12345 Main St, New York, NY 10001")?.zip).toBe("10001");
    expect(isKnownZip("12345 Main St, New York, NY 10001")).toBe(true);
    expect(zipCentroid(undefined as unknown as string)).toBeUndefined();
  });
});

describe("zipForArea phrase matching and cellMiles numeric safety", () => {
  test("matches whole area phrases and prefers the longest mentioned area", () => {
    expect(zipForArea("I live in East Harlem", "nyc")?.zip).toBe("10029");
    expect(zipForArea("I'm in Astoria", "nyc")?.zip).toBe("11102");
    expect(zipForArea("Midtown", "nyc")?.zip).toBe("10036");
    expect(zipForArea("Gramercy", "nyc")?.zip).toBe("10010");
  });

  test("rejects unrelated mid-word substring matches", () => {
    expect(zipForArea("bar", "sf")).toBeUndefined();
    expect(zipForArea("oast", "chicago")).toBeUndefined();
    expect(zipForArea("son", "nyc")).toBeUndefined();
    expect(zipForArea("psychosomatic researcher", "sf")).toBeUndefined();
  });

  test("returns Infinity for non-finite coordinates and finite miles for antipodal cells", () => {
    expect(cellMiles({ id: "bad", lat: Number.NaN, lon: 0 }, { id: "bad", lat: Number.NaN, lon: 0 })).toBe(Infinity);
    expect(cellMiles({ id: "a", lat: 0, lon: 0 }, { id: "b", lat: Number.POSITIVE_INFINITY, lon: 0 })).toBe(Infinity);
    const antipodal = cellMiles({ id: "n", lat: 0, lon: 0 }, { id: "s", lat: 0, lon: 180 });
    expect(Number.isFinite(antipodal)).toBe(true);
    expect(antipodal).toBeGreaterThan(12000);
  });

  test("preserves known home ZIP over later unknown 5-digit numbers and rejects malformed ZIP+4 in onboarding extraction and quote validation", () => {
    const zipTags = (text: string) =>
      loveOnboardTags(extractLoveProfile([{ text, asked: "location" }], undefined, { market: "nyc" }))
        .tags.map(({ tag }) => tag)
        .filter(tag => tag.startsWith("love:zip:"));

    const withLaterBuilding = "My home ZIP is 10025. The building number is 54321.";
    expect(normalizeZip(withLaterBuilding)).toBe("10025");
    expect(zipTags(withLaterBuilding)).toEqual(["love:zip:10025"]);

    const malformed = "10025-10027";
    expect(normalizeZip(malformed)).toBeUndefined();
    expect(zipTags(malformed)).toEqual([]);
    expect(() =>
      validateLoveReading({ location: { value: { zip: "10025", known: true }, quote: malformed } }, malformed),
    ).toThrow("bad_value:location");

    expect(zipForArea("EAST HARLEM", "nyc")?.zip).toBe("10029");
    expect(zipForArea("I live in East-Harlem.", "nyc")?.zip).toBe("10029");
    expect(zipForArea(" East   Harlem ", "nyc")?.zip).toBe("10029");
    expect(zipForArea("   ", "nyc")).toBeUndefined();
  });
});
