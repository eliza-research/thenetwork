import { describe, expect, it } from "vitest";
import { scorePlanGroup } from "../src/plans.ts";

const a = { id: "a", fit: 1, venueFit: 1, timeFit: 1 };
const b = { id: "b", fit: 1, venueFit: 1, timeFit: 1 };

describe("scorePlanGroup duplicate member", () => {
  it("counts a repeated member once", () => {
    const repeated = scorePlanGroup([a, b, { ...a, fit: 0 }], () => 0.5, () => false);
    const distinct = scorePlanGroup([a, b], () => 0.5, () => false);
    expect(repeated).toEqual(distinct);
  });

  it("still scores distinct members", () => {
    expect(scorePlanGroup([a, b], () => 0.5, () => false)?.score).toBe(0.75);
  });
});
