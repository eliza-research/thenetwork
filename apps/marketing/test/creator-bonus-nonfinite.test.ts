import { describe, expect, test } from "vitest";
import { computeCappedCreatorBonusCents } from "../src/antifraud.ts";

describe("computeCappedCreatorBonusCents", () => {
  test("a non-finite view, rate, join or cap input pays no bonus, not NaN", () => {
    const base = { viewsD14: 100_000, rateCentsPer1kViews: 100, verifiedNycAdultT2Joins: 50 };
    expect(computeCappedCreatorBonusCents(base)).toBe(10_000);
    expect(computeCappedCreatorBonusCents({ ...base, viewsD14: Number.NaN })).toBe(0);
    expect(computeCappedCreatorBonusCents({ ...base, viewsD14: Number.POSITIVE_INFINITY })).toBe(0);
    expect(computeCappedCreatorBonusCents({ ...base, rateCentsPer1kViews: Number.NaN })).toBe(0);
    expect(computeCappedCreatorBonusCents({ ...base, verifiedNycAdultT2Joins: Number.NaN })).toBe(0);
    expect(computeCappedCreatorBonusCents({ ...base, maxBonusCents: Number.NaN })).toBe(0);
    expect(computeCappedCreatorBonusCents({ ...base, maxBonusCents: Number.POSITIVE_INFINITY })).toBe(0);
  });
});
