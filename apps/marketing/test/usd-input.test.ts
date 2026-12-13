import { describe, expect, test } from "vitest";
import { centsToUsdInputValue } from "../web/format.ts";

/** The dollars an edit form shows for a stored cent amount, saved back the way the form saves it. */
const roundTrip = (cents: number) => Math.round((Number.parseFloat(centsToUsdInputValue(cents)) || 0) * 100);

describe("centsToUsdInputValue", () => {
  test("keeps the cents of a BD offer through an edit-form round trip", () => {
    expect(centsToUsdInputValue(25_050)).toBe("250.5");
    expect(roundTrip(25_050)).toBe(25_050);
    expect(roundTrip(25_049)).toBe(25_049);
    expect(roundTrip(1)).toBe(1);
    expect(roundTrip(0)).toBe(0);
    expect(roundTrip(9_999_999)).toBe(9_999_999);
  });
});
