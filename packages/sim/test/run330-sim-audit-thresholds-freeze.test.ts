import { describe, expect, test } from "vitest";
import { AUDIT } from "../src/apps/peon/audit.ts";

describe("sim-audit-thresholds-freeze", () => {
  test("sim-audit-thresholds-freeze", () => {
    expect(Object.isFrozen(AUDIT)).toBe(true); expect(() => { (AUDIT as Record<string, number>).maxRatio = 1; }).toThrow();
    expect(AUDIT).toEqual({ p: 0.005, pAsked: 0.05, minN: 4, maxRatio: 0.5 });
  });
});
