import { describe, expect, test } from "vitest";
import { LEVEL_TITLE, MARKET_PAY, SENIORITY_PAY } from "../src/apps/peon/skills.ts";

describe("peon pay tables", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LEVEL_TITLE)).toBe(true);
    expect(Object.isFrozen(SENIORITY_PAY)).toBe(true);
    expect(Object.isFrozen(MARKET_PAY)).toBe(true);
  });
});
