import { describe, expect, test } from "vitest";
import { ageRangeOf } from "../src/packs/dating/rules.ts";

describe("engine-age-range-invalid", () => {
  test("engine-age-range-invalid", () => {
    const opts = { asks: true, unknownDefaults: { ageSpread: 5 }, silentFallback: { enabled: false, ageSpread: 5 } } as never; expect(ageRangeOf({ age: 30, ageRange: [40, 25], silentAsks: [] } as never, opts)).toBeUndefined(); expect(ageRangeOf({ age: 30, ageRange: [25, NaN], silentAsks: [] } as never, opts)).toBeUndefined();
    expect(ageRangeOf({ age: 30, ageRange: [25, 40], silentAsks: [] } as never, opts)).toEqual([25, 40]); const noAsk = { asks: false, unknownDefaults: { ageSpread: NaN }, silentFallback: { enabled: false, ageSpread: 5 } } as never; expect(ageRangeOf({ age: 30, silentAsks: [] } as never, noAsk)).toBeUndefined();
  });
});
