import { describe, expect, test } from "vitest";
import { Rng } from "../../core/src/rng.ts";
import { planDate } from "../src/apps/slop/baselines.ts";

type Profile = Parameters<typeof planDate>[0];
const profile = (usuallyFree: string[], activities: string[]) =>
  ({ usuallyFree, activities, interests: [], shareableInterests: [] }) as unknown as Profile;

describe("planDate repeated slots", () => {
  test("a slot listed twice by both members appears once in the options", () => {
    const plan = planDate(
      profile(["mon_eve", "mon_eve", "tue_eve"], ["drinks", "drinks"]),
      profile(["mon_eve", "mon_eve"], ["drinks"]),
      new Rng(7),
    );
    expect(plan.options).toHaveLength(3);
    expect(new Set(plan.options).size).toBe(3);
    expect(plan.options[0]).toBe(0);
  });

  test("distinct shared slots still lead the options", () => {
    const plan = planDate(
      profile(["mon_eve", "tue_eve"], ["drinks"]),
      profile(["tue_eve", "mon_eve"], ["drinks"]),
      new Rng(7),
    );
    expect(new Set(plan.options).size).toBe(3);
    expect(plan.options.slice(0, 2).sort()).toEqual([0, 1]);
  });
});
