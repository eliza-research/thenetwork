import { describe, expect, test } from "vitest";
import { SlopBehavior } from "../src/apps/slop/behavior.ts";

describe("sim-slop-feedback-rating-nan", () => {
  test("sim-slop-feedback-rating-nan", () => {
    const oracle = { p: () => ({ hidden: { replyProb: 1, honesty: 1 } }) } as never; const out = new SlopBehavior(oracle, 7).feedback("m1" as never, "coin", { ea: Number.NaN, eb: 0.5, quality: 0, good: false, wantsSecondA: false, wantsSecondB: false, bothWantSecond: false }, "a"); expect(Number.isInteger(out.rating)).toBe(true); expect(out.rating).toBeGreaterThanOrEqual(1); expect(out.rating).toBeLessThanOrEqual(5);
    const oracle = { p: () => ({ hidden: { replyProb: 1, honesty: 1 } }) } as never; const out = new SlopBehavior(oracle, 7).feedback("m1" as never, "coin", { ea: 1, eb: 0.5, quality: 1, good: true, wantsSecondA: true, wantsSecondB: true, bothWantSecond: true }, "a"); expect(out.rating).toBeGreaterThanOrEqual(4);
  });
});
