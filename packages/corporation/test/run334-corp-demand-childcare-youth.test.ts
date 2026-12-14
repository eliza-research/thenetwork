import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-childcare-youth", () => {
  test("corp-demand-childcare-youth", () => {
    expect(assessRegulatoryFootprint("childcare swaps for parents", []).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("weekend help", ["babysitting for kids"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("adult dinner club", []).youthSafetyRisk).toBe(false);
  });
});
