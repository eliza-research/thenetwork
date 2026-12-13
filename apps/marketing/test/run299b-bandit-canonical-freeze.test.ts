import { describe, expect, test } from "vitest";
import { CANONICAL_GAME_BANDIT_ARMS, CANONICAL_TRACK_TO_DESIRE_LANE, DEFAULT_BANDIT_POLICY } from "../src/bandit.ts";

describe("bandit canonical table freeze", () => {
  test("track map, arm list and default policy are frozen", () => {
    expect(Object.isFrozen(CANONICAL_TRACK_TO_DESIRE_LANE)).toBe(true);
    expect(Object.isFrozen(CANONICAL_GAME_BANDIT_ARMS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_BANDIT_POLICY)).toBe(true);
    expect(() => (DEFAULT_BANDIT_POLICY as { maxArmShareBps: number }).maxArmShareBps = 10_000).toThrow();
    expect(DEFAULT_BANDIT_POLICY.maxArmShareBps).toBe(6_000);
    expect(CANONICAL_TRACK_TO_DESIRE_LANE.cold_email).toBe("money_work");
  });
});
