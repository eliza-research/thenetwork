import { describe, expect, test } from "vitest";
import { toHourlyEquivalentCents } from "../src/packs/business/gig.ts";

describe("toHourlyEquivalentCents invalid rates", () => {
  test("non-finite and negative rates convert to zero for every unit", () => {
    expect(toHourlyEquivalentCents("GigHourly", NaN)).toBe(0);
    expect(toHourlyEquivalentCents("GigHourly", Infinity)).toBe(0);
    expect(toHourlyEquivalentCents("GigDaily", -800)).toBe(0);
    expect(toHourlyEquivalentCents("GigFixed", NaN, 4)).toBe(0);
  });

  test("valid rates still convert as before", () => {
    expect(toHourlyEquivalentCents("GigHourly", 5000)).toBe(5000);
    expect(toHourlyEquivalentCents("GigDaily", 40000)).toBe(5000);
    expect(toHourlyEquivalentCents("GigFixed", 20000, 4)).toBe(5000);
    expect(toHourlyEquivalentCents("GigFixed", 0, 4)).toBe(0);
  });
});
