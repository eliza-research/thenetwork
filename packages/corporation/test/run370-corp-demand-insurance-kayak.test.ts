import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-kayak", () => {
  test("corp-demand-insurance-kayak", () => {
    expect(assessRegulatoryFootprint("kayak partners", ["kayak trips together"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("canoe rentals", ["canoe partners at dawn"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
