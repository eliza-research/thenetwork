import { describe, expect, test } from "vitest";
import { AUDIT } from "../src/apps/peon/audit.ts";

describe("sim-audit-thresholds-frozen", () => {
  test("sim-audit-thresholds-frozen", () => {
    { expect(Object.isFrozen(AUDIT)).toBe(true); expect(() => { (AUDIT as { p: number }).p = 1; }).toThrow(); }
    { expect(AUDIT.p).toBe(0.005); expect(AUDIT.minN).toBe(4); }
  });
});
