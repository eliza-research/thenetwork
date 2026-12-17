import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-chimney-septic", () => {
  test("corp-demand-licensing-chimney-septic", () => {
    expect(assessRegulatoryFootprint("chimney sweep bookings", ["a chimney sweep before winter"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("septic pumping services", ["septic tank pumping for the house"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("chimney-sweep bookings", ["a chimney sweep before winter"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
