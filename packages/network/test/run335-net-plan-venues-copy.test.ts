import { describe, expect, test } from "vitest";
import { planVenuesForCity } from "../src/plans.ts";

describe("net-plan-venues-copy", () => {
  test("net-plan-venues-copy", () => {
    const venues = planVenuesForCity("nyc"); const count = venues.length; venues.length = 0;
    expect(planVenuesForCity("nyc").length).toBe(count); expect(count).toBeGreaterThan(0);
  });
});
