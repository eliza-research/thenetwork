import { describe, expect, it } from "vitest";
import { applyLearnedCadence } from "../src/attention.ts";
const explicit = {
  mode: "digest", digestDays: [1], digestHour: 12, digestPeriod: "week",
  categoryWeight: {}, maxItemsPerDigest: 3, romanceInDigest: false,
} as never;
describe("applyLearnedCadence negatives", () => {
  it("clamps learned weight and cap at zero", () => {
    const out = applyLearnedCadence(explicit, { capOverride: -5, categoryWeight: { social: -2 } } as never);
    expect(out.capOverride).toBe(0);
    expect(out.categoryWeight.social).toBe(0);
  });
});
