import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-scouts-little-league", () => {
  test("corp-demand-youth-scouts-little-league", () => {
    expect(assessRegulatoryFootprint("cub scout packs", ["cub scouts meeting weekly"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("little league teams", ["little league coaching"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("cub-scout packs", ["cub scouts meeting weekly"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
