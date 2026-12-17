import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-real-estate-mortgage", () => {
  test("corp-demand-licensing-real-estate-mortgage", () => {
    expect(assessRegulatoryFootprint("real estate agent referrals", ["a real estate agent for the sale"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("mortgage broker advice", ["a mortgage broker for preapproval"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("real-estate agent referrals", ["a real estate agent for the sale"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
