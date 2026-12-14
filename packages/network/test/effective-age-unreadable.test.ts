import { describe, expect, test } from "vitest";
import { effectiveAgeOf } from "../service/snapshot.ts";

const now = Date.UTC(2026, 0, 1);

describe("effectiveAgeOf", () => {
  test("an unreadable stored age is unknown instead of a number outside the human range", () => {
    expect(effectiveAgeOf({ matching_age: "abc" }, now)).toBeUndefined();
    expect(effectiveAgeOf({ matching_age: Number.NaN }, now)).toBeUndefined();
    expect(effectiveAgeOf({ matching_age: -5 }, now)).toBeUndefined();
    expect(effectiveAgeOf({ matching_age: 999 }, now)).toBeUndefined();
    expect(effectiveAgeOf({ matching_age: 30, ab_signup_minor_cap: Number.NaN }, now)).toBeUndefined();
  });

  test("a readable stored age keeps its value, capped or not", () => {
    expect(effectiveAgeOf({ matching_age: 30 }, now)).toBe(30);
    expect(effectiveAgeOf({ matching_age: "30" }, now)).toBe(30);
    expect(effectiveAgeOf({ matching_age: 30, ab_signup_minor_cap: 17 }, now)).toBe(17);
    expect(effectiveAgeOf({ matching_age: null }, now)).toBeUndefined();
  });
});
