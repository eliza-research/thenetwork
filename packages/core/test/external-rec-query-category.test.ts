import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";
describe("buildSanitizedExternalQuery category normalisation", () => {
  test("spaced/capitalised categories normalise to the safe slug", () => {
    for (const [input, want] of [["Live Music", "live_music"], [" engineering ", "engineering"]] as const) {
      const res = buildSanitizedExternalQuery({ city: "nyc", domain: "friendship", kind: "ExtPublicMunicipalEvent", category: input, candidateTags: [], isMinor: false });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.query.category).toBe(want);
    }
  });
});
