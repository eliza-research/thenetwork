import { describe, expect, test } from "vitest";
import { attentionCost } from "../src/attention.ts";

describe("attentionCost with unusable enjoyment", () => {
  test("a NaN enjoyment reads as no enjoyment, not a NaN cost", () => {
    expect(attentionCost([{ effort: "meet_short", enjoy: NaN }])).toBeCloseTo(1.4);
  });
  test("infinite enjoyment still clamps to the ends of the range", () => {
    expect(attentionCost([{ effort: "meet_short", enjoy: Infinity }])).toBe(1);
    expect(attentionCost([{ effort: "meet_short", enjoy: -Infinity }])).toBeCloseTo(1.4);
  });
  test("ordinary enjoyment is unchanged", () => {
    expect(attentionCost([{ effort: "meet_short", enjoy: 0.5 }])).toBeCloseTo(1.2);
    expect(attentionCost([])).toBe(1);
  });
});
