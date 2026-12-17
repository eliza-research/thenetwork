import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-appraiser-surveyor", () => {
  test("corp-demand-licensing-appraiser-surveyor", () => {
    expect(assessRegulatoryFootprint("appraiser bookings", ["an appraiser for the house"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("surveyor bookings", ["a surveyor for the boundary"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("appraiser-bookings", ["an appraiser for the house"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
