import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-mobile-home-condo", () => {
  test("corp-demand-fairhousing-mobile-home-condo", () => {
    expect(assessRegulatoryFootprint("mobile home parks", ["mobile homes for sale"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("condo boards", ["condominiums and their boards"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("mobile-home parks", ["mobile homes for sale"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
