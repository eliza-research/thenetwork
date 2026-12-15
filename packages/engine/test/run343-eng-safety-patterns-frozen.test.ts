import { describe, expect, test } from "vitest";
import { SAFETY_RISK_PATTERNS } from "../src/filters.ts";

describe("eng-safety-patterns-frozen", () => {
  test("eng-safety-patterns-frozen", () => {
    expect(Object.isFrozen(SAFETY_RISK_PATTERNS)).toBe(true);
    expect(SAFETY_RISK_PATTERNS.length).toBeGreaterThan(5);
  });
});
