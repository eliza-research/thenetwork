import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

function draft(text: string) {
  const parsed = parseExchangeCommand(text, ctx);
  if (parsed.kind !== "command" || parsed.command.kind !== "create") return undefined;
  return parsed.command.draft;
}

describe("housing price periods", () => {
  test("a weekly or nightly housing price reads as its monthly equivalent", () => {
    expect(draft("sublet my apartment $400/week")?.priceCents).toBe(173810);
    expect(draft("sublet my apartment $100/night")?.priceCents).toBe(304167);
    expect(draft("sublet my apartment $800 for two weeks")?.priceCents).toBe(173810);
  });

  test("monthly and non-housing prices are unchanged", () => {
    expect(draft("sublet my apartment $1,500/month")?.priceCents).toBe(150000);
    expect(draft("selling bike $300/week")?.priceCents).toBe(30000);
  });

  test("a below-floor monthly price is still refused", () => {
    const parsed = parseExchangeCommand("sublet my apartment $500/month", ctx);
    expect(parsed.kind).toBe("refused");
    if (parsed.kind === "refused") expect(parsed.reason).toBe("price_outlier_scam");
  });
});
