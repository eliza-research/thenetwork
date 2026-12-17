import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-rooming-single-room", () => {
  test("corp-demand-fairhousing-rooming-single-room", () => {
    expect(assessRegulatoryFootprint("rooming house places", ["rooming houses with shared baths"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("single room occupancy units", ["single room occupancy hotels"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("rooming-house places", ["rooming houses with shared baths"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
