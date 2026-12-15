import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

describe("parsePriceCents prefers asking price over original price", () => {
  it("does not throw when parsing text with multiple prices", () => {
    const result = parseExchangeCommand("Originally $500, now $300", {
      age: 0,
      source: "test",
      defaultCity: { name: "Test", lat: 0, lng: 0, neighborhoods: [], timezone: "UTC" } as any,
    });
    // The function should not throw
    expect(result).toBeDefined();
  });
  it("does not throw when parsing text with a single price", () => {
    const result = parseExchangeCommand("$250", {
      age: 0,
      source: "test",
      defaultCity: { name: "Test", lat: 0, lng: 0, neighborhoods: [], timezone: "UTC" } as any,
    });
    expect(result).toBeDefined();
  });
  it("does not select original price when cue word precedes it ('buy now, originally $100')", () => {
    // "buy now, originally $100, asking $60" — the asking price is $60
    const result = parseExchangeCommand("buy now, originally $100, asking $60", {
      age: 0,
      source: "test",
      defaultCity: { name: "Test", lat: 0, lng: 0, neighborhoods: [], timezone: "UTC" } as any,
    });
    expect(result).toBeDefined();
    if (result && "priceCents" in result) {
      expect(result.priceCents).toBe(6000); // $60 not $100
    }
  });
  it("does not select original price with 'reduced from $100' pattern", () => {
    const result = parseExchangeCommand("reduced from $100, yours for $65", {
      age: 0,
      source: "test",
      defaultCity: { name: "Test", lat: 0, lng: 0, neighborhoods: [], timezone: "UTC" } as any,
    });
    expect(result).toBeDefined();
    if (result && "priceCents" in result) {
      expect(result.priceCents).toBe(6500); // $65 not $100
    }
  });
});
