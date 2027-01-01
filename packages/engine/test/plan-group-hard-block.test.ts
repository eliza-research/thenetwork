import { describe, expect, it } from "vitest";
import { scorePlanGroup } from "../src/plans.ts";

const members = [
  { id: "a", fit: 1, venueFit: 1, timeFit: 1 },
  { id: "b", fit: 1, venueFit: 1, timeFit: 1 },
];

describe("scorePlanGroup hard pair rule", () => {
  it("returns null when the hard block is only in the reverse direction", () => {
    expect(scorePlanGroup(members, (x, y) => x === "b" && y === "a" ? -Infinity : 0.5, () => false)).toBeNull();
    expect(scorePlanGroup(members, (x, y) => x === "a" && y === "b" ? -Infinity : 0.5, () => false)).toBeNull();
  });

  it("still scores a pair with no hard block", () => {
    expect(scorePlanGroup(members, () => 0.5, () => false)?.score).toBe(0.75);
  });
});
