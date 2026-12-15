import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-footprint-plurals", () => {
  test("corp-demand-footprint-plurals", () => {
    const fp = assessRegulatoryFootprint("weekend clubs", ["brokers arranging charters with firearms"]);
    expect(fp.licensingRisk).toBe(true); expect(fp.insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("weekend clubs", ["activities for adults"]).licensingRisk).toBe(false);
  });
});
