import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-rafting-kayaking", () => {
  test("corp-demand-insurance-rafting-kayaking", () => {
    expect(assessRegulatoryFootprint("whitewater rafting trips", ["whitewater rafting guides"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("kayaking tours", ["kayaking on the river"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("whitewater-rafting trips", ["whitewater rafting guides"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
