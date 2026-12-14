import { describe, expect, test } from "vitest";
import { BUSINESS_ENGINE_CONFIG, businessPack } from "../src/packs/business/index.ts";

describe("business engine config and pack", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(BUSINESS_ENGINE_CONFIG)).toBe(true);
    expect(Object.isFrozen(BUSINESS_ENGINE_CONFIG.cities)).toBe(true);
    expect(Object.isFrozen(BUSINESS_ENGINE_CONFIG.budgets)).toBe(true);
    expect(Object.isFrozen(BUSINESS_ENGINE_CONFIG.budgets.open)).toBe(true);
    expect(Object.isFrozen(businessPack)).toBe(true);
  });
});
