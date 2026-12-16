import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-plumber-electrician", () => {
  test("corp-demand-licensing-plumber-electrician", () => {
    expect(assessRegulatoryFootprint("plumber referrals", ["a plumber for a leak"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("electrician help", ["an electrician for the panel"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
    expect(assessRegulatoryFootprint("hvac installs", ["hvac work this week"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("plumbers wanted", ["plumbing repairs"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("electricians wanted", ["electrical work at home"]).licensingRisk).toBe(true);
  });
});
