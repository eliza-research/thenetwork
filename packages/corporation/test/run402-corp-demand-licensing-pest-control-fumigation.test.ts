import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-pest-control-fumigation", () => {
  test("corp-demand-licensing-pest-control-fumigation", () => {
    expect(assessRegulatoryFootprint("pest control bookings", ["pest control for the kitchen"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("fumigation services", ["fumigation before moving in"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("pest-control bookings", ["pest control for the kitchen"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
