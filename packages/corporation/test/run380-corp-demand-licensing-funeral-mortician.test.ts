import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-funeral-mortician", () => {
  test("corp-demand-licensing-funeral-mortician", () => {
    expect(assessRegulatoryFootprint("funeral director referrals", ["a funeral director for arrangements"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("mortician services", ["a mortician near the hospital"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("funeral-director referrals", ["a funeral director for arrangements"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
