import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-dentist-veterinarian", () => {
  test("corp-demand-licensing-dentist-veterinarian", () => {
    expect(assessRegulatoryFootprint("dentist referrals", ["a dentist for a filling"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("veterinarian visits", ["a veterinarian for the dog"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
    expect(assessRegulatoryFootprint("dental-clinic referrals", ["a dental-clinic nearby"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("veterinary-care visits", ["veterinary-care for the dog"]).licensingRisk).toBe(true);
  });
});
