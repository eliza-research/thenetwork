import { describe, expect, test } from "vitest";
import { DEFAULT_RELAY_CLEF_WEIGHTS } from "../src/relayClef.ts";

describe("default relay clef weights freeze", () => {
  test("the weights, heads and feature weights are frozen", () => {
    expect(Object.isFrozen(DEFAULT_RELAY_CLEF_WEIGHTS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_RELAY_CLEF_WEIGHTS.heads)).toBe(true);
    expect(Object.isFrozen(DEFAULT_RELAY_CLEF_WEIGHTS.heads.scam)).toBe(true);
    expect(Object.isFrozen(DEFAULT_RELAY_CLEF_WEIGHTS.heads.scam.w)).toBe(true);
    expect(() => (DEFAULT_RELAY_CLEF_WEIGHTS.heads.scam as { hold: number }).hold = 1).toThrow();
    expect(DEFAULT_RELAY_CLEF_WEIGHTS.heads.scam.hold).toBe(0.5);
  });
});
