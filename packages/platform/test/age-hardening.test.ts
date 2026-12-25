import { describe, expect, test } from "vitest";
import { ageWrite, joinBirthDateUsable, verifiedBrowserBirthWrite, type AgeStanding } from "../src/age.ts";

const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);

const EMPTY_STANDING: AgeStanding = { person: undefined, floor: undefined };

describe("platform/age boundary hardening", () => {
  test("joinBirthDateUsable returns false instead of throwing RangeError on non-integer or non-finite inputs", () => {
    expect(joinBirthDateUsable(Number.NaN, NOW)).toBe(false);
    expect(joinBirthDateUsable(20000101.5, NOW)).toBe(false);
    expect(joinBirthDateUsable(-19950101, NOW)).toBe(false);
    expect(joinBirthDateUsable(20000101, Number.NaN)).toBe(false);
    expect(joinBirthDateUsable(20000101, Number.POSITIVE_INFINITY)).toBe(false);
  });

  test("verifiedBrowserBirthWrite returns undefined instead of throwing RangeError when person is missing or birthKey/at is invalid", () => {
    expect(verifiedBrowserBirthWrite(EMPTY_STANDING, Number.NaN, NOW)).toBeUndefined();
    expect(verifiedBrowserBirthWrite(EMPTY_STANDING, 20000101.5, NOW)).toBeUndefined();
    expect(verifiedBrowserBirthWrite(EMPTY_STANDING, 20000230, NOW)).toBeUndefined();
    expect(verifiedBrowserBirthWrite(EMPTY_STANDING, 20000101, Number.NaN)).toBeUndefined();
  });

  test("ageWrite returns undefined on non-finite timestamp or fractional stated age instead of throwing RangeError", () => {
    expect(ageWrite(EMPTY_STANDING, { kind: "age", age: 25 }, Number.NaN)).toBeUndefined();
    expect(ageWrite(EMPTY_STANDING, { kind: "age", age: 25.5 }, NOW)).toBeUndefined();
    expect(ageWrite(EMPTY_STANDING, { kind: "birthDate", birthDate: 20000101.5 }, NOW)).toBeUndefined();
    expect(ageWrite(EMPTY_STANDING, { kind: "age", age: 25 }, NOW)?.floor.age).toBe(25);
  });
});
