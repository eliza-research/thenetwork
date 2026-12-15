import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-plurals", () => {
  test("corp-demand-youth-plurals", () => {
    expect(assessRegulatoryFootprint("weekend clubs", ["activities for teenagers near schools"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("weekend clubs", ["activities for adults"]).youthSafetyRisk).toBe(false); expect(assessRegulatoryFootprint("marketplace", ["a marketplace for schoolchildren"]).youthSafetyRisk).toBe(true); expect(assessRegulatoryFootprint("chat app", ["chat app for schoolkids and under-18 users"]).youthSafetyRisk).toBe(true);
  });
});
