import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-homeless-shelter", () => {
  test("corp-demand-fairhousing-homeless-shelter", () => {
    expect(assessRegulatoryFootprint("homeless shelter beds", ["homeless shelters with openings"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("transitional housing places", ["transitional housing after shelter"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("homeless-shelter beds", ["homeless shelters with openings"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
