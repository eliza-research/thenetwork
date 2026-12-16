import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-equestrian", () => {
  test("corp-demand-insurance-equestrian", () => {
    expect(assessRegulatoryFootprint("equestrian partners", ["equestrian rides together"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("horseback trails", ["horseback riding partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
    expect(assessRegulatoryFootprint("equestrians meetup", []).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("rodeos near me", []).insuranceLiabilityRisk).toBe(true);
  });
});
