import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-youth-scouts", () => {
  test("corp-demand-youth-scouts", () => {
    expect(assessRegulatoryFootprint("scouts carpools", ["scouts pickup swaps"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("playgroup meetups", ["a playgroup for little ones"]).youthSafetyRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).youthSafetyRisk).toBe(false);
  });
});
