import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

function priceCents(text: string): number | null | undefined {
  const parsed = parseExchangeCommand(text, ctx);
  if (parsed.kind !== "command" || parsed.command.kind !== "create") return undefined;
  return parsed.command.draft.priceCents;
}

describe("exchange asking price after an original price", () => {
  test("the asking price, not the original price, is the listing price", () => {
    expect(priceCents("selling a desk, originally $300, now $75")).toBe(7500);
    expect(priceCents("selling a desk, was $300, asking $75")).toBe(7500);
    expect(priceCents("selling a desk, retail $300, yours for $75")).toBe(7500);
    expect(priceCents("selling a desk, paid $300 for it, selling for $75")).toBe(7500);
  });

  test("a lone stated price is unchanged", () => {
    expect(priceCents("selling a desk for $75")).toBe(7500);
    expect(priceCents("selling a desk, asking $75, originally $300")).toBe(7500);
    expect(priceCents("selling a desk $75, delivery $20")).toBe(7500);
  });
});
