import { describe, expect, test } from "vitest";
import { FAMILIES, FAMILY, MARKET_PAY, payMid, SENIORITY_PAY } from "../src/apps/peon/skills.ts";

describe("sim peon skills freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FAMILIES)).toBe(true);
    expect(Object.isFrozen(FAMILIES[0])).toBe(true);
    expect(Object.isFrozen(SENIORITY_PAY)).toBe(true);
    expect(Object.isFrozen(MARKET_PAY)).toBe(true);
    expect(() => (FAMILY as Map<string, unknown>).delete("software_engineer")).toThrow();
    expect(FAMILY.get("software_engineer")?.pay).toBe(140);
    expect(payMid("software_engineer", 3)).toBe(140);
  });
});
