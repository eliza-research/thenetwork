import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "./ci-tier-guard.ts";

describe("ci-tier-guard protected-name extensions", () => {
  test("a protected name keeps its tier in .mjs, .mts and .json spellings", () => {
    for (const [path, pathClass] of [
      ["packages/foo/memberage.mjs", "AgePolicy"],
      ["packages/core/src/policy.mjs", "AgePolicy"],
      ["packages/foo/consent.json", "ConsentOrLeak"],
      ["packages/foo/guard.mts", "ConsentOrLeak"],
      ["packages/foo/billing.json", "Billing"],
      ["packages/foo/stripe.cts", "Billing"],
    ] as const) {
      expect(classifyAffectedPaths([path]), path).toMatchObject({ pathClass, tier: "Tier2Protected" });
    }
  });

  test("an ordinary module stays routine", () => {
    expect(classifyAffectedPaths(["packages/foo/helper.mjs"])).toMatchObject({
      pathClass: "RoutineFeature", tier: "Tier1Routine",
    });
  });
});
