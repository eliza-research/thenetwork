import { describe, expect, test } from "vitest";
import { planDate } from "../src/apps/slop/baselines.ts";

describe("sim-plandate-unknown-slot", () => {
  test("sim-plandate-unknown-slot", () => {
    { const rng = { pick: (xs) => xs[0], shuffle: (xs) => xs }; const a = { activities: ["drinks"], usuallyFree: ["nope", "sat_pm"], shareableInterests: [], interests: [] }; const b = { activities: ["drinks"], usuallyFree: ["nope"], shareableInterests: [], interests: [] }; const plan = planDate(a as never, b as never, rng as never); expect(plan.options).not.toContain(-1); expect(plan.options).toHaveLength(3); }
    { const rng = { pick: (xs) => xs[0], shuffle: (xs) => xs }; const a = { activities: ["drinks"], usuallyFree: ["sat_pm"], shareableInterests: [], interests: [] }; const b = { activities: ["drinks"], usuallyFree: ["sat_pm"], shareableInterests: [], interests: [] }; const plan = planDate(a as never, b as never, rng as never); expect(plan.options[0]).toBeGreaterThanOrEqual(0); }
  });
});
