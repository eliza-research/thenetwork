import { describe, expect, test } from "vitest";
import { planVenuesForCity } from "../src/plans.ts";

describe("plan-venues-aliasing", () => {
  test("plan-venues-aliasing", () => {
    const first = planVenuesForCity("nyc");
    const originalName = first[0]!.name;
    first[0]!.name = "Mutated"; first.length = 0;
    expect(planVenuesForCity("nyc")[0]?.name).toBe(originalName);
    expect(planVenuesForCity("nyc").length).toBeGreaterThan(0);
  });
});
