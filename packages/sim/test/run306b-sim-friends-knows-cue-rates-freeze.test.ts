import { describe, expect, test } from "vitest";
import { CUE_RATES, KNOWS } from "../src/apps/friends/snapshot.ts";

describe("friends knows/cue rates", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(KNOWS)).toBe(true);
    expect(Object.isFrozen(KNOWS.minimal)).toBe(true);
    expect(Object.isFrozen(CUE_RATES)).toBe(true);
    expect(Object.isFrozen(CUE_RATES.bot)).toBe(true);
    expect(Object.isFrozen(CUE_RATES.bot.byTier)).toBe(true);
  });
});
