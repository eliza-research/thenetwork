import { describe, expect, test } from "vitest";
import { memberReliabilityMultiplier, memberReliabilityTier } from "../src/filters.ts";

const world = (rel: Record<string, unknown>) => ({ reliability: { a: rel } }) as never;

describe("engine reliability with non-finite evidence", () => {
  test("all-NaN evidence is no evidence, never NaN out", () => {
    const w = world({ noShows: Number.NaN, lateCancels4h: Number.NaN, ghostAfterYes: Number.POSITIVE_INFINITY,
      strikes: Number.NaN, completedSinceLastNoShow: Number.NaN, completed90d: Number.NaN });
    expect(memberReliabilityMultiplier(w, "a" as never)).toBe(1);
    expect(memberReliabilityTier(w, "a" as never)).toBe("RelOk");
  });
  test("ordinary adverse evidence still lowers the multiplier within range", () => {
    const m = memberReliabilityMultiplier(world({ noShows: 3, completedSinceLastNoShow: 0 }), "a" as never);
    expect(m).toBeGreaterThanOrEqual(0.5);
    expect(m).toBeLessThan(1);
  });
});
