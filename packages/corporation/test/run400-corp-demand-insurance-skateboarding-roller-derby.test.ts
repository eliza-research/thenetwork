import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-skateboarding-roller-derby", () => {
  test("corp-demand-insurance-skateboarding-roller-derby", () => {
    expect(assessRegulatoryFootprint("skateboarding sessions", ["skateboarding at the park"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("roller derby teams", ["roller derby practice nights"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("skateboarding-sessions", ["skateboarding at the park"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
