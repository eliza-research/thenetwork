import { describe, expect, test } from "vitest";
import { effectiveAgeOf } from "../service/snapshot.ts";

const NOW = Date.UTC(2026, 11, 26, 16, 0, 0);

describe("effectiveAgeOf signup_minor_cap", () => {
  test("caps matching_age when birth readings are absent", () => {
    expect(effectiveAgeOf({ matching_age: 28, age_missing: false, ab_signup_minor_cap: 16 }, NOW)).toBe(16);
  });

  test("caps matching_age to 18 when signup_minor_cap is 18 and birth readings are absent", () => {
    expect(effectiveAgeOf({ matching_age: 28, age_missing: false, ab_signup_minor_cap: 18 }, NOW)).toBe(18);
  });

  test("never raises matching_age below signup_minor_cap when birth readings are absent", () => {
    expect(effectiveAgeOf({ matching_age: 15, age_missing: false, ab_signup_minor_cap: 16 }, NOW)).toBe(15);
  });

  test("keeps consoleAgeColumns rows capped by signup_minor_cap", () => {
    expect(effectiveAgeOf({
      matching_age: 25,
      age_missing: false,
      ab_birth_exact: false,
      ab_age_conflict: false,
      ab_signup_minor_cap: 17,
    }, NOW)).toBe(17);
  });

  test("caps birth readings when signup_minor_cap is lower", () => {
    expect(effectiveAgeOf({
      matching_age: 28,
      age_missing: false,
      ab_birth_date: 19980515,
      ab_birth_lower: 19980515,
      ab_birth_upper: 19980515,
      ab_birth_youngest: 19980515,
      ab_signup_minor_cap: 16,
    }, NOW)).toBe(16);
  });

  test("returns undefined when age_missing is true or matching_age is null without birth readings", () => {
    expect(effectiveAgeOf({ matching_age: 28, age_missing: true, ab_signup_minor_cap: 16 }, NOW)).toBeUndefined();
    expect(effectiveAgeOf({ matching_age: null, age_missing: false, ab_signup_minor_cap: 16 }, NOW)).toBeUndefined();
  });

  test("preserves matching_age when signup_minor_cap is null or undefined", () => {
    expect(effectiveAgeOf({ matching_age: 28, age_missing: false, ab_signup_minor_cap: null }, NOW)).toBe(28);
    expect(effectiveAgeOf({ matching_age: 28, age_missing: false }, NOW)).toBe(28);
  });

  test("coerces numeric string signup_minor_cap values", () => {
    expect(effectiveAgeOf({
      matching_age: "28",
      age_missing: false,
      ab_signup_minor_cap: "16" as unknown as number,
    }, NOW)).toBe(16);
  });
});
