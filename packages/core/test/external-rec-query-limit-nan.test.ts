import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";
describe("buildSanitizedExternalQuery limit", () => {
  test("NaN limit uses the default, finite limits still clamp", () => {
    const base = { city: "nyc", domain: "friendship", kind: "ExtPublicMunicipalEvent", candidateTags: ["interest:bouldering"], isMinor: false } as never;
    const nan = buildSanitizedExternalQuery({ ...(base as object), limit: Number.NaN } as never);
    expect(nan.ok && nan.query.limit).toBe(5);
    const big = buildSanitizedExternalQuery({ ...(base as object), limit: 99 } as never);
    expect(big.ok && big.query.limit).toBe(20);
  });
});
