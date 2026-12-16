import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-preschool-kindergarten", () => {
  test("corp-demand-youth-preschool-kindergarten", () => {
    expect(assessRegulatoryFootprint("preschool places", ["preschool pickup help"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("kindergarten runs", ["kindergarten drop-off"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
