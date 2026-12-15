import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-trampoline-paragliding", () => {
  test("corp-demand-insurance-trampoline-paragliding", () => {
    expect(assessRegulatoryFootprint("trampoline park meetups", ["bungee jumping trips"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("paragliding partners", ["hang gliding weekends"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
