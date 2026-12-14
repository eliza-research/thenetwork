import { describe, expect, test } from "vitest";
import { planDate } from "../src/apps/slop/baselines.ts";

describe("sim-slop-plandate-unknown-slot", () => {
  test("sim-slop-plandate-unknown-slot", () => {
    const profile = (usuallyFree: string[]) => ({ activities: [], usuallyFree, interests: [], shareableInterests: [] }) as never; const rng = { pick: (xs: unknown[]) => xs[0], shuffle: (xs: unknown[]) => [...xs] } as never; const out = planDate(profile(["bogus_slot", "mon_eve"]), profile(["bogus_slot"]), rng); expect(out.options).not.toContain(-1); expect(out.options[0]).toBe(0);
    const profile = (usuallyFree: string[]) => ({ activities: [], usuallyFree, interests: [], shareableInterests: [] }) as never; const rng = { pick: (xs: unknown[]) => xs[0], shuffle: (xs: unknown[]) => [...xs] } as never; expect(planDate(profile(["tue_eve"]), profile(["tue_eve"]), rng).options[0]).toBe(1);
  });
});
