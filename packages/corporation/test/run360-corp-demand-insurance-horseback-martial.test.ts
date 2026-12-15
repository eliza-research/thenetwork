import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-horseback-martial", () => {
  test("corp-demand-insurance-horseback-martial", () => {
    expect(assessRegulatoryFootprint("horseback rides", ["weekend equestrian outings"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("martial arts sparring", ["boxing practice partners"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
