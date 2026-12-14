import { describe, expect, test } from "vitest";
import { KNOWS, SIGNAL_RATES } from "../src/apps/slop/snapshot.ts";

describe("slop knows/signal rates", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(KNOWS)).toBe(true);
    expect(Object.isFrozen(KNOWS.minimal)).toBe(true);
    expect(Object.isFrozen(SIGNAL_RATES)).toBe(true);
    expect(Object.isFrozen(SIGNAL_RATES.age_liar)).toBe(true);
    expect(Object.isFrozen(SIGNAL_RATES.age_liar.byTier)).toBe(true);
  });
});
