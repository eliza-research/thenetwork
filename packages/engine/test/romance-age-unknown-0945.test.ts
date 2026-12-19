import { describe, expect, test } from "vitest";
import { romanceCompatible } from "../src/packs/network/rules.ts";

const seeker = (ageMin = 25, ageMax = 40) => ({ romance: { ageMin, ageMax, seeks: [] } }) as never;
const other = (age: number) => ({ m: { age }, romance: { is: [] } }) as never;

describe("romanceCompatible unknown age", () => {
  test("a non-finite age or range bound is not compatible", () => {
    expect(romanceCompatible(seeker(), other(Number.NaN))).toBe(false);
    expect(romanceCompatible(seeker(), other(Number.POSITIVE_INFINITY))).toBe(false);
    expect(romanceCompatible(seeker(Number.NaN), other(30))).toBe(false);
    expect(romanceCompatible(seeker(25, Number.NaN), other(30))).toBe(false);
  });

  test("finite ages keep the stated range", () => {
    expect(romanceCompatible(seeker(), other(30))).toBe(true);
    expect(romanceCompatible(seeker(), other(24))).toBe(false);
    expect(romanceCompatible(seeker(), other(41))).toBe(false);
  });
});
