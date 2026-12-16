import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-assisted-senior-living", () => {
  test("corp-demand-fairhousing-assisted-senior-living", () => {
    expect(assessRegulatoryFootprint("assisted living tours", ["assisted living for a parent"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("senior living moves", ["senior living communities nearby"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("assisted-living tours", ["assisted living for a parent"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
