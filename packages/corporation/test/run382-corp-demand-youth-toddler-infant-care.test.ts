import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-toddler-infant-care", () => {
  test("corp-demand-youth-toddler-infant-care", () => {
    expect(assessRegulatoryFootprint("toddler playgroups", ["toddler playgroups on weekday mornings"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("infant care swaps", ["infant care while parents work"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("toddler-playgroups", ["toddler playgroups on weekday mornings"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
