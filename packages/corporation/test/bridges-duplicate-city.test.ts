import { describe, expect, test } from "vitest";
import { bridgeSupplyDemandToCorporation } from "../src/bridges.ts";
describe("supply-demand bridge duplicate cities", () => {
  test("a repeated city processes once and changed paths clean", () => {
    const proposals: Array<Record<string, unknown>> = [];
    const corp = {
      sponsorship: { createCohortCard: () => ({ ok: false, code: "K_ANONYMITY_VIOLATION", reason: "small" }) },
      selfEvolution: { clusterDemand: (input: Record<string, unknown>) => {
        proposals.push(input);
        return { ok: true, proposal: { id: "p1" } };
      } },
    } as never;
    const signal = (city: string) => ({ city, unmatchedIntents: 30, belowThresholdIntents: 0,
      activeAdults: 100, densityTier: "dense", fillRate: 0.5 }) as never;
    const result = bridgeSupplyDemandToCorporation([signal("nyc"), signal(" NYC ")], corp,
      { defaultChangedPaths: [" src/a.ts ", "src/a.ts", ""] });
    expect(result.processedCities).toBe(1);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.changedPaths).toEqual(["src/a.ts"]);
  });
});
