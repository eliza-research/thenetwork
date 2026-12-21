import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { riskTerms } from "../src/filters.ts";

describe("money ask with a bare or spelled-out amount", () => {
  test.each([
    "venmo me 50",
    "zelle me 20 please",
    "cash app me 75",
    "paypal us 100",
    "wire me 500",
    "venmo me fifty",
    "send me fifty bucks",
    "lend me twenty dollars",
    "give me five hundred dollars",
    "spot me twenty-five bucks",
  ])("riskTerms flags %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text).length).toBeGreaterThan(0);
  });

  test.each([
    "venmo me $50",
    "send me 50 bucks",
    "lend me cash",
  ])("existing money ask still flags: %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text).length).toBeGreaterThan(0);
  });

  test.each([
    "send me 50 photos",
    "give me five minutes",
    "send me two tickets",
    "lend me a hand",
    "venmo me your username",
    "send me fifty photos from the trip",
  ])("benign text passes: %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text)).toEqual([]);
  });
});
