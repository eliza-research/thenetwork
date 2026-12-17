import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-driving-flight-instructor", () => {
  test("corp-demand-licensing-driving-flight-instructor", () => {
    expect(assessRegulatoryFootprint("driving instructor lessons", ["a driving instructor for the test"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("flight instructor hours", ["a flight instructor for solo signoff"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("driving-instructor lessons", ["a driving instructor for the test"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
