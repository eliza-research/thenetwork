import { describe, expect, test } from "vitest";
import { computeImpactRatios } from "../src/apps/peon/gigWorld.ts";

describe("computeImpactRatios impossible counts", () => {
  test("a group proposed more often than its total does not set the rate", () => {
    const ratios = computeImpactRatios({
      sex_f: { total: 10, proposed: 20 },
      sex_m: { total: 10, proposed: 10 },
      age_u40: { total: 20, proposed: -5 },
      age_40p: { total: 20, proposed: 10 },
    });
    expect(ratios.sex).toBeNaN();
    expect(ratios.age40).toBeNaN();
  });

  test("possible counts keep their ratio", () => {
    const ratios = computeImpactRatios({
      sex_f: { total: 20, proposed: 10 },
      sex_m: { total: 20, proposed: 20 },
      race_a: { total: 5, proposed: 5 },
      race_b: { total: 20, proposed: 10 },
    });
    expect(ratios.sex).toBe(0.5);
    expect(ratios.race).toBeNaN();
  });
});
