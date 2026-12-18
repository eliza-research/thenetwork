import { describe, expect, test } from "vitest";
import { generatePersonas } from "../src/generator.ts";

describe("persona city roster", () => {
  test("a weight for a city outside the roster does not place personas there", () => {
    const personas = generatePersonas({ n: 12, seed: 7, cities: ["sf"], cityWeights: { nyc: 1 }, minorShare: 0, adversarialRate: 0 });
    expect(personas.every(p => p.homeCity === "sf")).toBe(true);
  });
  test("weights inside the roster still place personas", () => {
    const personas = generatePersonas({ n: 12, seed: 7, cities: ["sf", "nyc"], cityWeights: { sf: 0, nyc: 1 }, minorShare: 0, adversarialRate: 0 });
    expect(personas.every(p => p.homeCity === "nyc")).toBe(true);
  });
});
