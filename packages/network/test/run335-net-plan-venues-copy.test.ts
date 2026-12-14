import { describe, expect, test } from "vitest";
import { planVenuesForCity } from "../src/plans.ts";

describe("net-plan-venues-copy", () => {
  test("net-plan-venues-copy", () => {
    const venues = planVenuesForCity("nyc"); const count = venues.length; venues.length = 0;
    expect(planVenuesForCity("nyc").length).toBe(count); expect(count).toBeGreaterThan(0); { const copy = planVenuesForCity("nyc"); const name = copy[0]!.name; const acts = copy[0]!.activities.length; const open = copy[0]!.hours.weekday[0]; copy[0]!.name = "mutated"; copy[0]!.activities.length = 0; copy[0]!.hours.weekday[0] = 0; const again = planVenuesForCity("nyc"); expect(again[0]!.name).toBe(name); expect(again[0]!.activities.length).toBe(acts); expect(again[0]!.hours.weekday[0]).toBe(open); }
  });
});
