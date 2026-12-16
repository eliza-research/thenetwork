import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-fairhousing-tenement", () => {
  test("corp-demand-fairhousing-tenement", () => {
    expect(assessRegulatoryFootprint("tenement rooms", ["a tenement room downtown"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("rooming house beds", ["a rooming house near transit"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).fairHousingRisk).toBe(false);
    expect(assessRegulatoryFootprint("tenements downtown", ["rooming houses near transit"]).fairHousingRisk).toBe(true);
    expect(assessRegulatoryFootprint("boarding-house beds", []).fairHousingRisk).toBe(true);
  });
});
