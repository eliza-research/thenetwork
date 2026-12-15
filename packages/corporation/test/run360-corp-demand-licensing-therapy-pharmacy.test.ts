import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-therapy-pharmacy", () => {
  test("corp-demand-licensing-therapy-pharmacy", () => {
    expect(assessRegulatoryFootprint("therapy matching", ["find a therapist nearby"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("pharmacy delivery", ["prescriptions from a local pharmacy"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
