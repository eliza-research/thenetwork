import { describe, expect, test } from "vitest";
import { memberReliabilityMultiplier } from "../src/member-reliability.ts";

describe("memberReliabilityMultiplier huge counts", () => {
  test("huge finite counts stay inside the promised range instead of NaN", () => {
    const m = memberReliabilityMultiplier({ noShows: 1e308, completed90d: 1e308 } as never);
    expect(Number.isFinite(m)).toBe(true);
    expect(m).toBeGreaterThanOrEqual(0.5);
    expect(m).toBeLessThanOrEqual(1);
  });

  test("no adverse evidence still returns exactly one", () => {
    expect(memberReliabilityMultiplier(undefined)).toBe(1);
    expect(memberReliabilityMultiplier({} as never)).toBe(1);
  });
});
