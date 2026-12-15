import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-scuba-surfing", () => {
  test("corp-demand-insurance-scuba-surfing", () => {
    expect(assessRegulatoryFootprint("scuba club", ["weekend diving trips together"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("surfing meetups", ["beginner surfing lessons"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
