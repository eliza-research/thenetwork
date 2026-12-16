import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-surfing-scuba", () => {
  test("corp-demand-insurance-surfing-scuba", () => {
    expect(assessRegulatoryFootprint("surfing lessons", ["surfing partners at dawn"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("scuba diving trips", ["scuba diving certification"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
    expect(assessRegulatoryFootprint("scuba-diving trips", ["scuba-diving certification"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("free-diving club", ["free-diving at dawn"]).insuranceLiabilityRisk).toBe(true);
  });
});
