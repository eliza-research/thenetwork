import { describe, expect, test } from "vitest";
import { CUE_RATES, KNOWS } from "../src/apps/friends/snapshot.ts";

describe("sim-friends-knows-cue-frozen", () => {
  test("sim-friends-knows-cue-frozen", () => {
    expect(Object.isFrozen(KNOWS)).toBe(true); expect(Object.isFrozen(KNOWS.rich)).toBe(true); expect(Object.isFrozen(CUE_RATES)).toBe(true); expect(Object.isFrozen(CUE_RATES.bot)).toBe(true); expect(Object.isFrozen(CUE_RATES.bot!.byTier)).toBe(true);
    expect(KNOWS.rich.activities).toBe(1); expect(CUE_RATES.bot!.tag).toBe("safety:bot_pattern");
  });
});
