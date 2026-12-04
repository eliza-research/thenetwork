// spec/cityTravel.md, "Story: Pick a fair meeting area within travel limits"
import { describe, expect, test } from "vitest";
import { chooseFairMidpoint, getCity } from "../src/cities.ts";
import {
  fairMidpointCostScaled,
  fairMidpointNetCostScaled,
  isValidMidpoint,
  isWithinTravelLimit,
  lawMidpointCostNonNegative,
  lawMidpointCostWithinMinimaxBounds,
  lawMidpointNetCostNonNegative,
  lawRelaxStepCappedAtTen,
  lawTravelLimitMustBePositive,
  lawValidMidpointRespectsMaxBound,
  maxRelaxStepMin,
} from "../src/generated/cityTravel.ts";

describe("cityTravel travel limits and fair midpoint cost", () => {
  test("travel time stays within positive limit plus bounded relaxation up to 10 minutes", () => {
    expect(maxRelaxStepMin).toBe(10);
    expect(isWithinTravelLimit(25, 25, 0)).toBe(true);
    expect(isWithinTravelLimit(35, 25, 10)).toBe(true);
    expect(isWithinTravelLimit(36, 25, 10)).toBe(false);
    expect(isWithinTravelLimit(25, 25, 11)).toBe(false);
    expect(isWithinTravelLimit(25, 25, -1)).toBe(false);
    expect(isWithinTravelLimit(-1, 25, 0)).toBe(false);
    expect(isWithinTravelLimit(0, 0, 5)).toBe(false);
    expect(isWithinTravelLimit(10, -5, 5)).toBe(false);

    for (const maxT of [-5, 0, 10, 25, 35, 45]) {
      for (const lim of [-1, 0, 15, 25, 30]) {
        for (const rel of [-1, 0, 5, 10, 11]) {
          expect(isValidMidpoint(maxT, lim, rel)).toBe(isWithinTravelLimit(maxT, lim, rel));
          expect(lawRelaxStepCappedAtTen(maxT, lim, rel)).toBe(true);
          expect(lawTravelLimitMustBePositive(maxT, lim, rel)).toBe(true);
          expect(lawValidMidpointRespectsMaxBound(maxT, lim, rel)).toBe(true);
        }
      }
    }
  });

  test("fair midpoint cost weights 60% max + 40% mean and clamps net cost at zero", () => {
    expect(fairMidpointCostScaled(20, 15)).toBe(180);
    expect(fairMidpointNetCostScaled(20, 15, 50)).toBe(130);
    expect(fairMidpointNetCostScaled(20, 15, 500)).toBe(0);

    for (const maxT of [0, 10, 20, 35]) {
      for (const meanT of [0, 10, 20, 35]) {
        expect(lawMidpointCostNonNegative(maxT, meanT)).toBe(true);
        expect(lawMidpointCostWithinMinimaxBounds(maxT, meanT)).toBe(true);
        for (const bonus of [0, 20, 200, 600]) {
          expect(lawMidpointNetCostNonNegative(maxT, meanT, bonus)).toBe(true);
        }
      }
    }
  });

  test("chooseFairMidpoint respects each launch city's travel limit and bounded relaxation", () => {
    const nyc = getCity("nyc")!;
    const picked = chooseFairMidpoint("nyc", ["Williamsburg", "West Village"], "date");
    expect(picked).toBeDefined();
    expect(isValidMidpoint(picked!.maxMinutes, nyc.dateMaxMinutes, picked!.relaxedBy)).toBe(true);
    expect(picked!.relaxedBy).toBeLessThanOrEqual(maxRelaxStepMin);
    expect(picked!.costScaled).toBeGreaterThanOrEqual(0);
    expect(picked!.costScaled).toBeLessThanOrEqual(fairMidpointCostScaled(picked!.maxMinutes, picked!.meanMinutes));

    // A pair separated by an impassable barrier beyond dateMaxMinutes + 10 is refused
    expect(chooseFairMidpoint("la", ["Santa Monica", "Highland Park"], "date")).toBeUndefined();
  });
});
