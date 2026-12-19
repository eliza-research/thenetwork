import { describe, expect, test } from "vitest";
import { plantedCareerHire } from "../src/planted-career.ts";

const member = (observed: number) => ({
  id: "m1", adult: true, circle: 0, market: "nyc",
  lanes: { Hire: { side: "Offering", observed, reviewed: 1 } },
  seeks: [], offers: [],
}) as never;

describe("plantedCareerHire seniority", () => {
  test("an observed score past the table does not price the seat at NaN", () => {
    for (const observed of [1000, Number.NaN, -50]) {
      const { facets } = plantedCareerHire(member(observed), {} as never, "manhattan");
      expect(JSON.stringify(facets)).not.toContain("NaN");
      expect(facets.some(f => /^\$\d+k to \$\d+k$/.test(f.value))).toBe(true);
    }
  });

  test("an in-range observed score still prices the seat", () => {
    const { facets } = plantedCareerHire(member(60), {} as never, "manhattan");
    expect(facets.some(f => /^\$\d+k to \$\d+k$/.test(f.value))).toBe(true);
  });
});
