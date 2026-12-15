import { describe, expect, test } from "vitest";
import { applyLearnedCadence } from "../src/attention.ts";

describe("eng-learned-cadence-days-copy", () => {
  test("eng-learned-cadence-days-copy", () => {
    const explicit = { mode: "digest", digestDays: [1, 3], digestHour: 12, digestPeriod: "week", categoryWeight: {}, maxItemsPerDigest: 2, romanceInDigest: false } as never;
    const out = applyLearnedCadence(explicit, {});
    out.digestDays.push(5);
    expect((explicit as { digestDays: number[] }).digestDays).toEqual([1, 3]);
    expect(out.digestDays).toEqual([1, 3, 5]);
  });
});
