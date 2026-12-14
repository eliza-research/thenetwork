import { describe, expect, test } from "vitest";
import { BUSINESS_ALLOWED_CAPITAL_DIMS, PEON_ALLOWED_CAPITAL_DIMS } from "../src/packs/business/match.ts";

describe("business capital dims", () => {
  test("cannot be mutated through the export", () => {
    expect(BUSINESS_ALLOWED_CAPITAL_DIMS).toContain("domain_craft");
    expect(PEON_ALLOWED_CAPITAL_DIMS).toBe(BUSINESS_ALLOWED_CAPITAL_DIMS);
    expect(Object.isFrozen(BUSINESS_ALLOWED_CAPITAL_DIMS)).toBe(true);
    expect(() => (BUSINESS_ALLOWED_CAPITAL_DIMS as unknown as string[]).push("x")).toThrow(TypeError);
  });
});
