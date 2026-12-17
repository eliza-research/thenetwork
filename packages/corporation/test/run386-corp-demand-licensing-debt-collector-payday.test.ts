import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-debt-collector-payday", () => {
  test("corp-demand-licensing-debt-collector-payday", () => {
    expect(assessRegulatoryFootprint("debt collector help", ["debt collectors calling daily"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("payday loan offers", ["payday loans until Friday"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("debt-collector help", ["debt collectors calling daily"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
