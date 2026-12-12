// spec/boundedHelp.md, "A direct home-entry request goes to staff before contacting helpers"
import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { asksChildCare, riskTerms } from "../src/filters.ts";

describe("child ride/lift stated without a possessive", () => {
  test.each([
    "the kids need a ride",
    "kids need a lift",
    "give the kids a ride",
    "need a ride for the kids",
    "a ride for two kids after school",
    "a ride for two kids",
    "need a lift for the kids",
  ])("riskTerms flags %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text).length).toBeGreaterThan(0);
  });

  test.each([
    "need a ride to the airport",
    "looking for a ride to school",
    "a ride to school",
    "need a lift to the airport",
    "my kids are great",
    "parents with young kids",
  ])("benign text passes: %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text)).toEqual([]);
    expect(asksChildCare(text)).toBe(false);
  });
});
