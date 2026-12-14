import { describe, expect, test } from "vitest";
import { canActivateCityExpansion } from "../src/cities.ts";

describe("canActivateCityExpansion", () => {
  test("a non-finite adult or venue count does not make a city ready", () => {
    expect(canActivateCityExpansion("sf", Number.NaN, 10).ready).toBe(false);
    expect(canActivateCityExpansion("sf", 500, Number.NaN).ready).toBe(false);
    expect(canActivateCityExpansion("sf", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY).ready).toBe(false);
    expect(canActivateCityExpansion("sf", Number.NaN, Number.NaN).verifiedStage2Adults).toBe(0);
  });

  test("finite counts at the thresholds still make a city ready", () => {
    const result = canActivateCityExpansion("sf", 500, 50);
    expect(result.ready).toBe(true);
    expect(result.verifiedStage2Adults).toBe(500);
  });
});
