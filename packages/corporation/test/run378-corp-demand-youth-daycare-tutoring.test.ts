import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-daycare-tutoring", () => {
  test("corp-demand-youth-daycare-tutoring", () => {
    expect(assessRegulatoryFootprint("daycare places", ["daycare pickup help"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("childcare centers tours", ["childcare centers near home"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("daycare-places", ["daycare pickup help"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
