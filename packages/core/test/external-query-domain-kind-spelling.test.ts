import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";
describe("buildSanitizedExternalQuery domain and kind spelling", () => {
  test("padded domain and kind read canonical for a minor municipal query", () => {
    const out = buildSanitizedExternalQuery({
      city: "nyc", domain: " Friendship ", kind: " ExtPublicMunicipalEvent ",
      candidateTags: [], isMinor: true,
    } as never);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.query.domain).toBe("friendship");
      expect(out.query.kind).toBe("ExtPublicMunicipalEvent");
    }
    const adult = buildSanitizedExternalQuery({
      city: "nyc", domain: " Dating ", kind: "ExtPublicEvent",
      candidateTags: [], isMinor: false,
    } as never);
    expect(adult.ok).toBe(true);
    if (adult.ok) expect(adult.query.domain).toBe("dating");
  });
});
