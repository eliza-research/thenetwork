import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-psychologist-therapist", () => {
  test("corp-demand-licensing-psychologist-therapist", () => {
    expect(assessRegulatoryFootprint("psychologist referrals", ["a psychologist for assessment"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("therapist bookings", ["a therapist for weekly sessions"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("psychologist-referrals", ["a psychologist for assessment"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
