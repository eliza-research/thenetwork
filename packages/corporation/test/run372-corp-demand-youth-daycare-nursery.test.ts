import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-daycare-nursery", () => {
  test("corp-demand-youth-daycare-nursery", () => {
    expect(assessRegulatoryFootprint("daycare swaps", ["daycare help on weekdays"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("nursery places", ["a nursery near home"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
