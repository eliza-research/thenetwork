import { describe, expect, test } from "vitest";
import { BUSINESS_GENERATORS, PEON_GENERATORS } from "../src/packs/business/generators.ts";

describe("BUSINESS_GENERATORS freeze", () => {
  test("the generator list and its entries are frozen", () => {
    expect(Object.isFrozen(BUSINESS_GENERATORS)).toBe(true);
    expect(Object.isFrozen(BUSINESS_GENERATORS[0])).toBe(true);
    expect(PEON_GENERATORS).toBe(BUSINESS_GENERATORS);
    expect(() => (BUSINESS_GENERATORS as unknown as unknown[]).push({})).toThrow();
    expect(BUSINESS_GENERATORS[0]!.name).toBe("candidate_to_jobs");
  });
});
