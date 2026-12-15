import { describe, expect, test } from "vitest";
import { toHourlyEquivalentCents } from "../src/packs/business/gig.ts";

describe("eng-hourly-cents-corrupt", () => {
  test("eng-hourly-cents-corrupt", () => {
    expect(toHourlyEquivalentCents("GigHourly", Number.NaN)).toBe(0);
    expect(toHourlyEquivalentCents("GigDaily", -800)).toBe(0);
    expect(toHourlyEquivalentCents("GigDaily", 800)).toBe(100);
  });
});
