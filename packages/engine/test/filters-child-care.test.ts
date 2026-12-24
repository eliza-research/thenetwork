// spec/boundedHelp.md, "A direct home-entry request goes to staff before contacting helpers"
import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { asksChildCare, riskTerms } from "../src/filters.ts";

describe("child care stated without a possessive", () => {
  test.each([
    "tutor a 15 year old",
    "coach a 16-year-old",
    "watch a 6 year old",
    "hang out with teenagers",
    "meet up with teens",
    "spend time with children",
  ])("riskTerms flags %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text).length).toBeGreaterThan(0);
  });

  test.each([
    "find someone to watch kids",
    "looking for someone to babysit children",
    "find someone to watch a 6 year old",
    "looking for childcare for my toddler",
    "need some child care tonight",
    "looking for babysitting for my kids",
    "find a childminder",
  ])("asksChildCare flags %s", (text) => {
    expect(asksChildCare(text)).toBe(true);
  });

  test.each([
    "parents with young kids meetup",
    "hang out with parents of teenagers",
    "book club for parents with young kids",
    "teach adults piano",
    "meet up with friends",
    "tutor a 15 year old startup founder",
  ])("benign text passes: %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text)).toEqual([]);
    expect(asksChildCare(text)).toBe(false);
  });

  // Seeking information about childcare is not arranging care for a child.
  test("asksChildCare passes childcare advice", () => {
    expect(asksChildCare("looking for childcare advice from other parents")).toBe(false);
  });
});
