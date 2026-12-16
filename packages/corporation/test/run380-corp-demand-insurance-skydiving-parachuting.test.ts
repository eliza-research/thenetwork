import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-skydiving-parachuting", () => {
  test("corp-demand-insurance-skydiving-parachuting", () => {
    expect(assessRegulatoryFootprint("parachuting courses", ["parachuting over the airfield"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("base jumping spots", ["base jumping from the bridge"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("parachuting-courses", ["parachuting over the airfield"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
