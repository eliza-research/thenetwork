import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-rock-climbing-bouldering", () => {
  test("corp-demand-insurance-rock-climbing-bouldering", () => {
    expect(assessRegulatoryFootprint("rock climbing partners", ["rock climbing at the crag"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("bouldering sessions", ["bouldering after work"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("rock-climbing partners", ["rock climbing at the crag"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
