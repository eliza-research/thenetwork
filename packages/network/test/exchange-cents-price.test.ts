import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

function draft(text: string) {
  const result = parseExchangeCommand(text, ctx);
  return result.kind === "command" && result.command.kind === "create"
    ? result.command.draft
    : undefined;
}

describe("exchange prices stated in cents", () => {
  test("reads a cents price like the same price in dollars", () => {
    expect(draft("selling stickers for 50 cents")?.priceCents).toBe(50);
    expect(draft("selling a stamp for 1 cent")?.priceCents).toBe(1);
    expect(draft("offer it for 50 cents")?.priceCents).toBe(50);
    expect(draft("selling stickers for $0.50")?.priceCents).toBe(50);
    expect(draft("selling my couch for 50 dollars")?.priceCents).toBe(5000);
  });

  test("keeps a malformed cents amount unread", () => {
    expect(draft("selling stickers for 50.5 cents")?.priceCents).toBeNull();
    expect(draft("selling stickers for 50 euros")?.priceCents).toBeNull();
  });
});
