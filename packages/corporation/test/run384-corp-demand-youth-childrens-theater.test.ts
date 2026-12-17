import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-childrens-theater", () => {
  test("corp-demand-youth-childrens-theater", () => {
    expect(assessRegulatoryFootprint("childrens theater classes", ["childrens theater on Saturdays"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("kids theater auditions", ["kids theater casting calls"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("childrens-theater classes", ["childrens theater on Saturdays"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
    expect(assessRegulatoryFootprint("children’s theater classes", ["children’s theater on Saturdays"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("kids theatre auditions", ["kids theatre casting calls"]).youthSafetyRisk).toBe(true);
  });
});
