import { describe, expect, it } from "vitest";
import { meanEnjoyment } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (enjoyment: Record<string, number>) => ({ enjoyment }) as unknown as ObsOpportunity;

describe("meanEnjoyment with malformed values", () => {
  it("a NaN or infinite enjoyment does not poison the mean", () => {
    expect(meanEnjoyment(opp({ a: Number.NaN, b: 0.8 }))).toBe(0.8);
    expect(meanEnjoyment(opp({ a: Number.POSITIVE_INFINITY }))).toBe(0);
  });
  it("enjoyment reads within its 0..1 scale", () => {
    expect(meanEnjoyment(opp({ a: 2, b: -1 }))).toBe(0.5);
    expect(meanEnjoyment(opp({ a: 0.6, b: 0.8 }))).toBeCloseTo(0.7);
  });
});
