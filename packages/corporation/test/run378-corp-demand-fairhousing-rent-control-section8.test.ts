import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-rent-control-section8", () => {
  test("corp-demand-fairhousing-rent-control-section8", () => {
    expect(assessRegulatoryFootprint("rent control advice", ["rent control rules for the unit"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("section 8 housing search", ["section 8 housing with vouchers"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("rent-control advice", ["rent control rules for the unit"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
