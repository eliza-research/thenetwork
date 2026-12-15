import { describe, expect, test } from "vitest";
import { applyLearnedCadence } from "../src/attention.ts";

describe("eng-learned-cadence-negative-cap", () => {
  test("eng-learned-cadence-negative-cap", () => {
    const explicit = { mode: "digest", digestDays: [1], digestHour: 12, digestPeriod: "week", categoryWeight: {}, maxItemsPerDigest: 3, romanceInDigest: false } as never;
    expect(applyLearnedCadence(explicit, { capOverride: -5 }).capOverride).toBe(0);
    expect(applyLearnedCadence(explicit, { capOverride: 2.9 }).capOverride).toBe(2);
    expect(applyLearnedCadence(explicit, { categoryWeight: { social: -1 } as never }).categoryWeight.social).toBe(0);
  });
});
