import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-regulatory-mortgage", () => {
  test("corp-demand-regulatory-mortgage", () => {
    expect(assessRegulatoryFootprint("mortgage matching", ["members want help finding a home loan"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("hiking buddies", ["weekend trail walks"]).licensingRisk).toBe(false);
  });
});
