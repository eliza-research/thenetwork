import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-auctioneer-pawnbroker", () => {
  test("corp-demand-licensing-auctioneer-pawnbroker", () => {
    expect(assessRegulatoryFootprint("auctioneer hiring", ["an auctioneer for the estate sale"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("pawnbroker loans", ["a pawnbroker near downtown"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("auctioneer-hiring", ["an auctioneer for the estate sale"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
