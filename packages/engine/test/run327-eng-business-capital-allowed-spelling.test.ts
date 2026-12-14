import { describe, expect, test } from "vitest";
import { businessCapitalAllowed } from "../src/humanVector.ts";

describe("eng-business-capital-allowed-spelling", () => {
  test("eng-business-capital-allowed-spelling", () => {
    expect(businessCapitalAllowed(" Domain-Craft ")).toBe(true); expect(businessCapitalAllowed("verified skill")).toBe(true);
    expect(businessCapitalAllowed("domain_craft")).toBe(true); expect(businessCapitalAllowed("economic")).toBe(false);
  });
});
