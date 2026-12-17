import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-horseback-equestrian", () => {
  test("corp-demand-insurance-horseback-equestrian", () => {
    expect(assessRegulatoryFootprint("horseback riding trails", ["horseback riding on weekends"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("equestrian shows", ["equestrian jumping events"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("horseback-riding trails", ["horseback riding on weekends"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
  });
});
