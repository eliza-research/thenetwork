import { describe, expect, it } from "vitest";
import { parseExchangeCommand, type ExchangeParseContext } from "../src/exchange.ts";

// parseExchangeCommand only parses a price for offer-intent text (CREATE_PREFIX_RE /
// NATURAL_OFFER_RE / SPARE_SEAT_RE / SWAP_RE / ISO_RE) from an allowed source ("thread").
// The ctx below uses those shapes so the price assertions actually execute.
const CTX: ExchangeParseContext = { age: 25, source: "thread", defaultCity: "nyc" };

function priceOf(text: string): number | null | undefined {
  const result = parseExchangeCommand(text, CTX);
  if (result.kind !== "command" || result.command.kind !== "create") return undefined;
  return result.command.draft.priceCents;
}

describe("parseExchangeCommand price selection", () => {
  it("prefers the first stated amount when the last is marked as the original price", () => {
    // Asking price stated first, original price second: "$75" is the listing price.
    expect(priceOf("selling a desk for $75, originally $300")).toBe(7500);
  });

  it("prefers the asking amount when a trailing retail price follows", () => {
    expect(priceOf("selling a desk for $80 firm, retail price of $100")).toBe(8000);
  });

  it("keeps the last stated amount when the original price comes first", () => {
    // Original price first, asking price second: the last amount is the asking one.
    expect(priceOf("selling a desk, originally $100, selling $60")).toBe(6000);
  });

  it("leaves a lone price unchanged", () => {
    expect(priceOf("selling a desk for $250")).toBe(25000);
  });
});