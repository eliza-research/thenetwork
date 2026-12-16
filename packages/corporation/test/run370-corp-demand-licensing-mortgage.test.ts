import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-mortgage", () => {
  test("corp-demand-licensing-mortgage", () => {
    expect(assessRegulatoryFootprint("mortgage help", ["a mortgage for a first home"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("loan officer referrals", ["a loan officer who answers"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
