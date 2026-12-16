import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-duplex", () => {
  test("corp-demand-fairhousing-duplex", () => {
    expect(assessRegulatoryFootprint("duplex sharing", ["share a duplex downtown"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("mobile home park", ["a mobile home with roommates"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
  });
});
