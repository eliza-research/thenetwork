import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-electrician-plumber", () => {
  test("corp-demand-licensing-electrician-plumber", () => {
    expect(assessRegulatoryFootprint("electrician callouts", ["an electrician for the panel"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("plumber bookings", ["a plumber for the leak"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("electrician-callouts", ["an electrician for the panel"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
