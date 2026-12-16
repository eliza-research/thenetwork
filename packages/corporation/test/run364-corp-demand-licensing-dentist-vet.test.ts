import { describe, expect, test } from "vitest";
import { assessRegulatoryFootprint } from "../src/self-evolution/demand-miner.ts";

describe("corp-demand-licensing-dentist-vet", () => {
  test("corp-demand-licensing-dentist-vet", () => {
    expect(assessRegulatoryFootprint("dentist matching", ["find a dentist nearby"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("vet visits", ["a veterinarian for my cat"]).licensingRisk).toBe(true);
    expect(assessRegulatoryFootprint("book club", ["quiet reading nights"]).licensingRisk).toBe(false);
  });
});
