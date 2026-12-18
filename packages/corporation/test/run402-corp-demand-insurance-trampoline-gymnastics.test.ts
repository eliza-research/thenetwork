import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-insurance-trampoline-gymnastics", () => {
  test("corp-demand-insurance-trampoline-gymnastics", () => {
    expect(assessRegulatoryFootprint("trampoline park sessions", ["trampoline park with the crew"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("gymnastics classes", ["gymnastics practice nights"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("trampoline-park sessions", ["trampoline park with the crew"]).insuranceLiabilityRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).insuranceLiabilityRisk).toBe(false);
    expect(assessRegulatoryFootprint("watching gymnastics on TV", ["gymnastics highlights together"]).insuranceLiabilityRisk).toBe(false);
  });
});
