import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-plurals", () => {
  test("corp-demand-youth-plurals", () => {
    expect(assessRegulatoryFootprint("weekend clubs", ["activities for teenagers near schools"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("weekend clubs", ["activities for adults"]).youthSafetyRisk).toBe(false);
  });
});
