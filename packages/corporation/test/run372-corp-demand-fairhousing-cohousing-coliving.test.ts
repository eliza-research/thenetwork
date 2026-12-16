import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-cohousing-coliving", () => {
  test("corp-demand-fairhousing-cohousing-coliving", () => {
    expect(assessRegulatoryFootprint("cohousing groups", ["cohousing with neighbours"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("co-living spaces", ["a co-living house downtown"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
    expect(assessRegulatoryFootprint("co-housing groups", ["co housing with neighbours"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("co living spaces", ["coliving downtown"]).fairHousingRisk).toBe(true);
  });
});
