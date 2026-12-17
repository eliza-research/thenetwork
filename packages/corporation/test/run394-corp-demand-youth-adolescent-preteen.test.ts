import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-adolescent-preteen", () => {
  test("corp-demand-youth-adolescent-preteen", () => {
    expect(assessRegulatoryFootprint("adolescent mentoring", ["adolescent mentoring after classes"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("preteen clubs", ["preteen clubs with adult leads"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("adolescent-mentoring", ["adolescent mentoring after classes"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
