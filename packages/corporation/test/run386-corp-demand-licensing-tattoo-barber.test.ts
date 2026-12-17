import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-tattoo-barber", () => {
  test("corp-demand-licensing-tattoo-barber", () => {
    expect(assessRegulatoryFootprint("tattoo artist bookings", ["a tattoo artist for a sleeve"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("barber chairs", ["a barber for weekend cuts"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("tattoo-artist bookings", ["a tattoo artist for a sleeve"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
