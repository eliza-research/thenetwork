import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-realtor", () => {
  test("corp-demand-licensing-realtor", () => {
    expect(assessRegulatoryFootprint("realtor matching", ["find a real estate agent nearby"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("notary visits", ["a mobile notary for signings"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
