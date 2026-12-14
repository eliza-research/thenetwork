import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-regulatory-plural-forms", () => {
  test("corp-regulatory-plural-forms", () => {
    const fp = assessRegulatoryFootprint("apartments and boats for teens", []);
    expect(fp.fairHousingRisk).toBe(true);
    expect(fp.insuranceLiabilityRisk).toBe(true);
    expect(fp.youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", []).highRiskReasons).toEqual([]);
  });
});
