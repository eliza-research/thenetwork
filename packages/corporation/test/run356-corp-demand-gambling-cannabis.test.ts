import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-gambling-cannabis", () => {
  test("corp-demand-gambling-cannabis", () => {
    expect(assessRegulatoryFootprint("gambling nights", ["casino trips together"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("cannabis social club", ["vape friendly meetups"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading together"]).licensingRisk).toBe(false);
    expect(assessRegulatoryFootprint("casinos nearby", ["casino trips together"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("vapes and vaping", ["vape friendly meetups"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("betting nights", ["sports betting together"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("tobacco club", ["tobacco tasting together"]).licensingRisk).toBe(true);
  });
});
