import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-snowboarding-skiing", () => {
  test("corp-demand-insurance-snowboarding-skiing", () => {
    expect(assessRegulatoryFootprint("snowboarding lessons", ["snowboarding partners for the season"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("skiing trips", ["skiing weekends with a guide"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("snowboarding-lessons", ["snowboarding partners for the season"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
