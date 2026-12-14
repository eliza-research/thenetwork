import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery, type ExternalQueryBuildInput } from "../src/externalRecs.ts";

const build = (category: string) => buildSanitizedExternalQuery({
  city: "nyc",
  domain: "events",
  kind: "ExtPublicMunicipalEvent",
  candidateTags: [],
  category,
  isMinor: false,
  limit: 5,
} as ExternalQueryBuildInput);

describe("buildSanitizedExternalQuery category spelling", () => {
  test("a capitalised or padded category reads as the same category", () => {
    for (const category of ["Music", "MUSIC", " music ", "Live-Music"]) {
      const result = build(category);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.query.category).toBe(category.trim().toLowerCase());
    }
  });

  test("an unsafe category still drops out of the query", () => {
    for (const category of ["music!", "a".repeat(33), "two words", ""]) {
      const result = build(category);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.query.category).toBeUndefined();
    }
    const plain = build("music");
    expect(plain.ok && plain.query.category).toBe("music");
  });
});
