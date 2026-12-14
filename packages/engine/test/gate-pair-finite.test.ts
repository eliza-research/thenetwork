import { describe, expect, test } from "vitest";
import { gatePair } from "../src/match/pair.ts";
import type { MatchProfile } from "../src/match/profile.ts";
import type { World } from "../src/world.ts";

describe("gatePair non-finite arithmetic", () => {
  test("NaN and Infinity are refused below floor before eligibility", () => {
    const w = {} as World;
    const a = {} as MatchProfile;
    const b = {} as MatchProfile;
    for (const arithmetic of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const check = gatePair(w, a, b, arithmetic);
      expect(check.refusal).toBe("below_floor");
      expect(check.value).toBeLessThan(0);
    }
  });
});
