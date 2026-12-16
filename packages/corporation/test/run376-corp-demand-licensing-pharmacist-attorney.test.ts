import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-pharmacist-attorney", () => {
  test("corp-demand-licensing-pharmacist-attorney", () => {
    expect(assessRegulatoryFootprint("pharmacist advice", ["a pharmacist to review prescriptions"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("attorney referrals", ["an attorney for a contract"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("pharmacist-advice", ["a pharmacist to review prescriptions"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
