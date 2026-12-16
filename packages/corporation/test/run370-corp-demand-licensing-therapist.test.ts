import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-therapist", () => {
  test("corp-demand-licensing-therapist", () => {
    expect(assessRegulatoryFootprint("therapist referrals", ["a therapist who takes new clients"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("counselor visits", ["a counselor nearby"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
