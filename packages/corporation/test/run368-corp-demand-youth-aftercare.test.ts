import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-aftercare", () => {
  test("corp-demand-youth-aftercare", () => {
    expect(assessRegulatoryFootprint("aftercare swaps", ["aftercare pickup help"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("summer camp carpools", ["summer camp families nearby"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
