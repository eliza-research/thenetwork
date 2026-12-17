import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-hunting-archery", () => {
  test("corp-demand-insurance-hunting-archery", () => {
    expect(assessRegulatoryFootprint("hunting trips", ["hunting trips in season"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("archery ranges", ["archery practice nights"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("hunting-trips", ["hunting trips in season"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
