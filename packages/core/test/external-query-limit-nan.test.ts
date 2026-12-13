import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";
const base = { city: "nyc" as const, domain: "friendship" as const, kind: "ExtPublicMunicipalEvent" as const, candidateTags: [], isMinor: false };
describe("buildSanitizedExternalQuery limit guard", () => {
  test("non-finite limits fall back to the default", () => {
    for (const limit of [NaN, Infinity, -Infinity]) {
      const res = buildSanitizedExternalQuery({ ...base, limit });
      expect(res.ok && res.query.limit).toBe(5);
    }
  });
  test("controls: finite limits still clamp", () => {
    const res = buildSanitizedExternalQuery({ ...base, limit: 99 });
    expect(res.ok && res.query.limit).toBe(20);
  });
});
