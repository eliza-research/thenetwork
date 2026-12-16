import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-motorcycle", () => {
  test("corp-demand-insurance-motorcycle", () => {
    expect(assessRegulatoryFootprint("motorcycle rides", ["motorcycle trips together"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("dirt bike trails", ["dirt bike partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
