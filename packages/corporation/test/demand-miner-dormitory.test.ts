import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("DemandMiner fair-housing footprint", () => {
  test("dormitory and hostel demand reads as fair-housing footprint", () => {
    expect(assessRegulatoryFootprint("dormitory rooms for grad students", []).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("weekend plans", ["hostel bunk swaps near campus"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("running club calendar sync", ["weekend running circles"]).fairHousingRisk).toBe(false);
  });
});
