import { describe, expect, test } from "vitest";
import { LEVEL_TITLE, MARKET_PAY, SENIORITY_PAY } from "../src/apps/peon/skills.ts";

describe("sim-peon-pay-tables-frozen", () => {
  test("sim-peon-pay-tables-frozen", () => {
    expect(Object.isFrozen(LEVEL_TITLE)).toBe(true); expect(Object.isFrozen(SENIORITY_PAY)).toBe(true); expect(Object.isFrozen(MARKET_PAY)).toBe(true);
    expect(LEVEL_TITLE[3]).toBe("Senior"); expect(MARKET_PAY.sf).toBe(1.12);
  });
});
