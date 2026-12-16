import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-pharmacy", () => {
  test("corp-demand-licensing-pharmacy", () => {
    expect(assessRegulatoryFootprint("pharmacy runs", ["a pharmacy pickup nearby"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("dental visits", ["a dentist who takes walk-ins"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
