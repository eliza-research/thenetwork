import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-section8", () => {
  test("corp-demand-fairhousing-section8", () => {
    expect(assessRegulatoryFootprint("section 8 landlords", ["section 8 friendly places"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("public housing transfers", ["public housing neighbours"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
