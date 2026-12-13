import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";
const base = { city: "nyc" as const, domain: "friendship" as const, kind: "ExtPublicMunicipalEvent" as const, candidateTags: [], isMinor: false };
describe("buildSanitizedExternalQuery category normalisation", () => {
  test("padded or capitalised categories normalise", () => {
    const res = buildSanitizedExternalQuery({ ...base, category: " Housing " });
    expect(res.ok && res.query.category).toBe("housing");
  });
  test("controls: an unsafe category is still dropped", () => {
    const res = buildSanitizedExternalQuery({ ...base, category: "housing!" });
    expect(res.ok && res.query.category).toBeUndefined();
  });
});
