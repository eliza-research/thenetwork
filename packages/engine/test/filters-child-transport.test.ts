// spec/boundedHelp.md, "A direct home-entry request goes to staff before contacting helpers"
import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { asksChildCare, riskTerms } from "../src/filters.ts";

describe("child transport request stated without a possessive", () => {
  test.each([
    "need someone to take my kids to school",
    "need someone to take the kids to school",
    "can someone take the kids to school",
    "looking for someone to take the kids home",
    "can someone walk the kids home",
    "need someone to escort the kids",
    "need someone to bring the kids home",
    "need someone to fetch the kids",
    "can someone take two kids to school",
    "need someone to take kids to school",
  ])("riskTerms flags %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text).length).toBeGreaterThan(0);
  });

  test.each([
    "need a ride to the airport",
    "looking for a ride to school",
    "take me to the airport",
    "walk the dog home",
    "take the kids to school myself",
    "parents with young kids",
    "i take my kids to school every day",
    "can someone drive me to the airport",
  ])("benign text passes: %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text)).toEqual([]);
    expect(asksChildCare(text)).toBe(false);
  });
});
