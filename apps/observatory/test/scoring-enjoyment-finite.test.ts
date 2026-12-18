import { describe, expect, test } from "vitest";
import { meanEnjoyment } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (enjoyment: Record<string, number>) => ({ enjoyment }) as ObsOpportunity;

describe("meanEnjoyment", () => {
  test("a non-finite entry does not poison the mean", () => {
    expect(meanEnjoyment(opp({ a: Number.NaN, b: 1 }))).toBe(1);
    expect(meanEnjoyment(opp({ a: Number.POSITIVE_INFINITY }))).toBe(0);
    expect(meanEnjoyment(opp({}))).toBe(0);
  });

  test("an out-of-range entry reads at the edge of the 0..1 scale", () => {
    expect(meanEnjoyment(opp({ a: 2, b: -1 }))).toBe(0.5);
    expect(meanEnjoyment(opp({ a: 0.25, b: 0.75 }))).toBe(0.5);
  });
});
