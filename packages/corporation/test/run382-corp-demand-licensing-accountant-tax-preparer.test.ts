import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-accountant-tax-preparer", () => {
  test("corp-demand-licensing-accountant-tax-preparer", () => {
    expect(assessRegulatoryFootprint("accountant referrals", ["an accountant for the books"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("tax preparer help", ["a tax preparer for filing"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("accountant-referrals", ["an accountant for the books"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
