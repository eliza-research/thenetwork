import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-security-deposit", () => {
  test("corp-demand-fairhousing-security-deposit", () => {
    expect(assessRegulatoryFootprint("security deposit disputes", ["security deposit withheld after move out"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("deposit return help", ["deposit return deadlines explained"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("security-deposit disputes", ["security deposit withheld after move out"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
