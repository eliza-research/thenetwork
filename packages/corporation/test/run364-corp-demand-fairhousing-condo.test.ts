import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-condo", () => {
  test("corp-demand-fairhousing-condo", () => {
    expect(assessRegulatoryFootprint("condo sharing", ["share a condo downtown"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("townhouse mates", ["a townhouse with roommates"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
