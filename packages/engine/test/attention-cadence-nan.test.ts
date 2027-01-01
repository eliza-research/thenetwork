import { describe, expect, test } from "vitest";
import { applyLearnedCadence, capFor, maxItemsFor, type MemberAttention } from "../src/attention.ts";
import type { CadencePrefs } from "../src/types.ts";

const prefs = (over: Partial<CadencePrefs> = {}): CadencePrefs => ({
  mode: "digest", digestDays: [1, 3], digestHour: 12, digestPeriod: "week",
  categoryWeight: {}, maxItemsPerDigest: 2, romanceInDigest: false, ...over,
});
const member = (p: CadencePrefs): MemberAttention => ({
  memberId: "m1" as MemberAttention["memberId"], state: "normal", age: 30,
  tz: "UTC", quietHours: [22, 7], onlyWhenAsked: false, prefs: p,
});

describe("non-finite cadence preferences", () => {
  test("a NaN capOverride keeps the state cap instead of a NaN limit", () => {
    const cap = capFor(member(prefs({ capOverride: NaN })));
    expect(Number.isFinite(cap.limit)).toBe(true);
    expect(cap.limit).toBe(capFor(member(prefs())).limit);
  });
  test("a NaN maxItemsPerDigest keeps a finite digest size", () => {
    const n = maxItemsFor(member(prefs({ maxItemsPerDigest: NaN as CadencePrefs["maxItemsPerDigest"] })));
    expect(Number.isFinite(n)).toBe(true);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(3);
  });
  test("learned NaN fields do not overwrite explicit preferences", () => {
    const out = applyLearnedCadence(prefs({ capOverride: 2 }), {
      maxItemsPerDigest: NaN, capOverride: NaN, digestHour: NaN,
      categoryWeight: { romance: NaN },
    } as never);
    expect(out.maxItemsPerDigest).toBe(2);
    expect(out.capOverride).toBe(2);
    expect(out.digestHour).toBe(12);
    expect(out.categoryWeight.romance).toBeUndefined();
  });
  test("finite learned values still only quieten", () => {
    const out = applyLearnedCadence(prefs(), { maxItemsPerDigest: 1, digestHour: 9 });
    expect(out.maxItemsPerDigest).toBe(1);
    expect(out.digestHour).toBe(9);
  });
});
