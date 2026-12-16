import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-bungee-paragliding", () => {
  test("corp-demand-insurance-bungee-paragliding", () => {
    expect(assessRegulatoryFootprint("bungee jumping days", ["bungee jumping off the bridge"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("paragliding tandem flights", ["paragliding over the coast"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("bungee-jumping days", ["bungee jumping off the bridge"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
