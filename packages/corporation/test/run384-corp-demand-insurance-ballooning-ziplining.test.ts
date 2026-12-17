import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-ballooning-ziplining", () => {
  test("corp-demand-insurance-ballooning-ziplining", () => {
    expect(assessRegulatoryFootprint("hot air ballooning rides", ["hot air ballooning at sunrise"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("ziplining courses", ["ziplining through the canopy"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("hot-air ballooning rides", ["hot air ballooning at sunrise"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
    expect(assessRegulatoryFootprint("zipline tours", ["zipline tours over the valley"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("zip-line course", ["zip-line course bookings"]).insuranceLiabilityRisk).toBe(true);
  });
});
