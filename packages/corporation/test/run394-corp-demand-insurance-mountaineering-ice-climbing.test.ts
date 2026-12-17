import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-mountaineering-ice-climbing", () => {
  test("corp-demand-insurance-mountaineering-ice-climbing", () => {
    expect(assessRegulatoryFootprint("mountaineering courses", ["mountaineering rope teams"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("ice climbing days", ["ice climbing at the falls"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("mountaineering-courses", ["mountaineering rope teams"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
