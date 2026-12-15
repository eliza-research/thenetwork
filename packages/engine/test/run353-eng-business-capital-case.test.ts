import { describe, expect, test } from "vitest";
import { businessCapitalAllowed } from "../src/humanVector.ts";

describe("eng-business-capital-case", () => {
  test("eng-business-capital-case", () => {
    expect(businessCapitalAllowed(" Domain_Craft ")).toBe(true);
    expect(businessCapitalAllowed("SENIORITY")).toBe(true);
    expect(businessCapitalAllowed("appearance")).toBe(false);
  });
});
