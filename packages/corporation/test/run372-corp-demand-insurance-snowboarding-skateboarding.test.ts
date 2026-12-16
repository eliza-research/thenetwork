import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-snowboarding-skateboarding", () => {
  test("corp-demand-insurance-snowboarding-skateboarding", () => {
    expect(assessRegulatoryFootprint("snowboarding trips", ["snowboarding partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("skateboarding sessions", ["skateboarding at the park"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
    expect(assessRegulatoryFootprint("snowboard trips", ["a snowboarder looking for partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("skateboard sessions", ["a skateboarder at the park"]).insuranceLiabilityRisk).toBe(true);
  });
});
