import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-trampoline", () => {
  test("corp-demand-insurance-trampoline", () => {
    expect(assessRegulatoryFootprint("trampoline partners", ["trampoline sessions together"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("bungee trips", ["bungee jumping partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
