import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-ropes-challenge-course", () => {
  test("corp-demand-insurance-ropes-challenge-course", () => {
    expect(assessRegulatoryFootprint("ropes course sessions", ["ropes course at the camp"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("challenge course teams", ["challenge course practice nights"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("ropes-course sessions", ["ropes course at the camp"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
