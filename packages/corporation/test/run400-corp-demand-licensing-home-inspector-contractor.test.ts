import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-home-inspector-contractor", () => {
  test("corp-demand-licensing-home-inspector-contractor", () => {
    expect(assessRegulatoryFootprint("home inspector bookings", ["a home inspector before closing"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("general contractor hiring", ["general contractors for the remodel"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("home-inspector bookings", ["a home inspector before closing"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
