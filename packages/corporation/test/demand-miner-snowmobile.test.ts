import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("DemandMiner insurance footprint", () => {
  test("snowmobile and archery demand reads as insurance footprint", () => {
    expect(assessRegulatoryFootprint("snowmobile trail rides", []).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("weekend plans", ["archery range bookings"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("running club calendar sync", ["weekend running circles"]).insuranceLiabilityRisk).toBe(false);
  });
});
