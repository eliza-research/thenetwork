import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-coliving-dormitory", () => {
  test("corp-demand-fairhousing-coliving-dormitory", () => {
    expect(assessRegulatoryFootprint("coliving spaces", ["coliving houses with shared kitchens"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("dormitory places", ["dormitory rooms for the term"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("coliving-spaces", ["coliving houses with shared kitchens"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
