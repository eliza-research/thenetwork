import { describe, expect, test } from "vitest";
import { getIntentTaxonomy, isKnownDesireLane } from "../src/analytics/intent-taxonomy.ts";

describe("core-intent-lane-normalise", () => {
  test("core-intent-lane-normalise", () => {
    expect(getIntentTaxonomy(" Soulmate_Dating ")?.id).toBe("soulmate_dating");
    expect(isKnownDesireLane(" Soulmate_Dating ")).toBe(true);
  });
});
