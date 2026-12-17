import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-martial-arts-boxing", () => {
  test("corp-demand-insurance-martial-arts-boxing", () => {
    expect(assessRegulatoryFootprint("martial arts classes", ["martial arts sparring partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("boxing classes", ["boxing classes after work"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("martial-arts classes", ["martial arts sparring partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("packing club", ["boxing up old books for storage"]).insuranceLiabilityRisk).toBe(false);
  });
});
