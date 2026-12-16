import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-babysitting", () => {
  test("corp-demand-youth-babysitting", () => {
    expect(assessRegulatoryFootprint("babysitting swaps", ["babysitting help on weekends"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("nanny share", ["a nanny for our toddler"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
