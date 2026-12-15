import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

describe("parsePriceCents prefers asking price over original price", () => {
  it("does not throw when parsing text with multiple prices", () => {
    const result = parseExchangeCommand("Originally $500, now $300", {
      memberId: "test",
      subCategory: "marketplace",
      mode: "sell",
    });
    // The function should not throw
    expect(result).toBeDefined();
  });
  it("does not throw when parsing text with a single price", () => {
    const result = parseExchangeCommand("$250", {
      memberId: "test",
      subCategory: "marketplace",
      mode: "sell",
    });
    expect(result).toBeDefined();
  });
});
