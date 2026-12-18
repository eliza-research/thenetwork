import { describe, expect, test } from "vitest";
import { withAge } from "../src/store.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (over: Partial<ObsOpportunity>): ObsOpportunity =>
  ({ state: "PROPOSED", createdAt: 0, updatedAt: 0, ...over }) as ObsOpportunity;

describe("withAge", () => {
  test("a future createdAt reads as age zero, not a negative age", () => {
    expect(withAge(opp({ createdAt: 7_200_000 }), 0).ageHours).toBe(0);
    expect(withAge(opp({ state: "COMPLETED", createdAt: 7_200_000, updatedAt: 0 }), 0).ageHours).toBe(0);
  });

  test("a non-finite stamp reads as age zero, not NaN", () => {
    expect(withAge(opp({ createdAt: Number.NaN }), 0).ageHours).toBe(0);
  });

  test("an ordinary age is unchanged", () => {
    expect(withAge(opp({ createdAt: 0 }), 5_400_000).ageHours).toBe(1.5);
  });
});
