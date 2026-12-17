import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-caving-spelunking", () => {
  test("corp-demand-insurance-caving-spelunking", () => {
    expect(assessRegulatoryFootprint("caving trips", ["caving with experienced guides"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("spelunking weekends", ["spelunking in limestone caves"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("caving-trips", ["caving with experienced guides"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
