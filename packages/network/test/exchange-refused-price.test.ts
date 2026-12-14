import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

function priceCents(text: string): number | null | undefined {
  const parsed = parseExchangeCommand(text, ctx);
  if (parsed.kind !== "command" || parsed.command.kind !== "create") return undefined;
  return parsed.command.draft.priceCents;
}

// A price the seller rules out is not the listing price: the first dollar
// amount in the message used to win even when the seller refused it.
describe("refused exchange price", () => {
  test("a refused price does not become the listing price", () => {
    expect(priceCents("sell my bike, not for $50, for $100")).toBe(10000);
    expect(priceCents("sell my bike, not $50, $100")).toBe(10000);
    expect(priceCents("sell my bike, the price is not $50, it is $100")).toBe(10000);
  });

  test("a stated price still wins, refused or not", () => {
    expect(priceCents("sell my bike for $100, not $50")).toBe(10000);
    expect(priceCents("sell my bike for $100")).toBe(10000);
  });
});
