import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-motocross-atv", () => {
  test("corp-demand-insurance-motocross-atv", () => {
    expect(assessRegulatoryFootprint("motocross tracks", ["motocross practice days"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("atv riding tours", ["atv riding in the desert"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("motocross-tracks", ["motocross practice days"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
