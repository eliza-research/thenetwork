import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-midwife-doula", () => {
  test("corp-demand-licensing-midwife-doula", () => {
    expect(assessRegulatoryFootprint("midwife referrals", ["a midwife for home visits"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("doula support", ["a doula for the birth plan"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("midwife-referrals", ["a midwife for home visits"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
