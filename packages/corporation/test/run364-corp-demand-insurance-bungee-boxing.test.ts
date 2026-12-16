import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-bungee-boxing", () => {
  test("corp-demand-insurance-bungee-boxing", () => {
    expect(assessRegulatoryFootprint("bungee jumping", ["bungee trips together"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("boxing club", ["boxing sparring partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
