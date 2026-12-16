import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-eviction", () => {
  test("corp-demand-fairhousing-eviction", () => {
    expect(assessRegulatoryFootprint("eviction help", ["help after an eviction notice"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("foreclosure support", ["foreclosure advice nearby"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
