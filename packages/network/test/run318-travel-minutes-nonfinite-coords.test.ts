import { describe, expect, test } from "vitest";
import { travelMinutes, NEIGHBORHOOD } from "../src/geo.ts";

describe("travel-minutes-nonfinite-coords", () => {
  test("travel-minutes-nonfinite-coords", () => {
    const midtown = NEIGHBORHOOD.get("Midtown")!;
    expect(travelMinutes({ ...midtown, lat: Number.NaN }, midtown)).toBe(Number.POSITIVE_INFINITY);
    expect(travelMinutes(midtown, midtown)).toBe(0);
  });
});
