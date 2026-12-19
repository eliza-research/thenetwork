import { describe, expect, test } from "vitest";
import { planDate } from "../src/apps/love/baselines.ts";

const rng = { pick: (xs: unknown[]) => xs[0], shuffle: (xs: unknown[]) => [...xs] };
const profile = (usuallyFree: string[]) => ({
  activities: ["coffee"], usuallyFree, interests: [], shareableInterests: [],
});

describe("planDate free slots", () => {
  test("a slot both members list, one of them twice, is offered once", () => {
    const plan = planDate(
      profile(["mon_eve", "mon_eve", "tue_eve"]) as never,
      profile(["mon_eve", "tue_eve", "wed_eve"]) as never,
      rng as never,
    );
    expect(plan.options).toEqual([0, 1, 2]);
  });

  test("distinct free slots keep their order", () => {
    const plan = planDate(
      profile(["tue_eve", "wed_eve"]) as never,
      profile(["tue_eve", "wed_eve", "thu_eve"]) as never,
      rng as never,
    );
    expect(plan.options).toEqual([1, 2, 3]);
  });
});
