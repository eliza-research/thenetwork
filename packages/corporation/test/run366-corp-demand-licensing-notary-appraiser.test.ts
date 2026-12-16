import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-notary-appraiser", () => {
  test("corp-demand-licensing-notary-appraiser", () => {
    expect(assessRegulatoryFootprint("notary visits", ["a notary for my documents"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("home appraiser", ["an appraiser for the house"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
