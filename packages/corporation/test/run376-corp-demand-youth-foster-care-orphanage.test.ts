import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-foster-care-orphanage", () => {
  test("corp-demand-youth-foster-care-orphanage", () => {
    expect(assessRegulatoryFootprint("foster care support", ["foster care placements"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("orphanage visits", ["orphanage donation drives"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("foster-care support", ["foster care placements"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
